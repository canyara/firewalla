/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
'use strict';

// Links the action history rows one user action sent (firecommit#3550). A row that joins a group gets
// action.group.anchor, the ts of the row the group is named after; an anchor that rows may come before
// lists them in action.group.followers. Readers join every row linked either way into one group.
// The links are made when a row is saved, from the rows of the same phone before it: rules in
// action_group_rules.json (replaced as a whole by config actionGroupRules), the rows between the
// App's activity:begin and activity:end, and the op the App tags each request with (action.op, {id, name}):
// rows with the same named op are one group, named by the op, and never go through the rules. The App tags
// every other write with an unnamed op, an id without a name: those rows go through the rules like untagged
// ones, and the rules never join them with a row of a named op.

const _ = require('lodash');
const log = require('../net2/logger.js')(__filename);
const fc = require('../net2/config.js');
const shipped = require('./action_group_rules.json');

const VERSION = 1;
const MAX_ROWS = 500; // per phone, a bulk change is not worth more
const MAX_OPS = 64; // open ops, and ended activities waiting for a late end, per phone
const STALE = Symbol('stale'); // a replayed row no new row may link to

// values at a path from the row: `[]` takes every element, `*` every value, `<path>:after(<prefix>)` the
// rest of each string value that starts with prefix
function values(row, path) {
  const after = /^(.*):after\((.*)\)$/.exec(path);
  if (after) return values(row, after[1]).filter(v => _.isString(v) && v.startsWith(after[2])).map(v => v.substring(after[2].length));
  let current = [row];
  for (const seg of path.split('.')) {
    const each = seg.endsWith('[]');
    const key = each ? seg.slice(0, -2) : seg;
    let next = [];
    for (const c of current) {
      if (!_.isObject(c)) continue;
      if (key === '*') next.push(...Object.values(c));
      else if (_.has(c, key)) next.push(c[key]);
    }
    if (each) next = _.flatten(next.filter(Array.isArray));
    current = next;
  }
  return current.filter(v => !_.isNil(v));
}

function checkPath(path) {
  if (!_.isString(path) || !path || (path.includes('(') && !/^[^()]+:after\([^()]*\)$/.test(path)))
    throw new Error(`unsupported path ${path}`);
}

// link values are compared as strings, a device's tags are numbers and objectId.uid a string
const same = (a, b) => !_.isObject(a) && !_.isObject(b) && String(a) === String(b);

const VALUE_OPS = {
  eq: (vs, arg) => vs.some(v => _.isObject(arg) ? _.isEqual(v, arg) : same(v, arg)),
  ne: (vs, arg) => !vs.some(v => _.isObject(arg) ? _.isEqual(v, arg) : same(v, arg)),
  in: (vs, arg) => _.isArray(arg) && vs.some(v => arg.some(a => same(v, a))),
  prefix: (vs, arg) => vs.some(v => _.isString(v) && v.startsWith(arg)),
  exists: (vs, arg) => (vs.length > 0) === Boolean(arg),
  // missing or "": the App sends "" for a field it leaves unset (app_uid on a rule that is no app rule)
  empty: (vs, arg) => vs.every(v => v === '') === Boolean(arg),
  contains: (vs, arg) => vs.some(v => _.isString(v) ? v.includes(arg) : _.isArray(v) && v.some(e => same(e, arg))),
};

const scalar = v => _.isString(v) || _.isFinite(v) || _.isBoolean(v);
const strings = v => _.isString(v) || (_.isArray(v) && v.length > 0 && v.every(_.isString));
// what each operator takes; a wrong one would match every row or throw while grouping
const VALUE_ARGS = {
  eq: v => v !== undefined, ne: v => v !== undefined,
  in: v => _.isArray(v) && v.every(scalar), prefix: v => _.isString(v) && v !== '', exists: _.isBoolean, empty: _.isBoolean,
  // every string starts with and contains ""
  contains: v => scalar(v) && v !== '',
};

// a matcher as a function of a row; an unknown field or operator, an argument of the wrong type, or an empty
// object, which would constrain nothing, throws, so the rule is skipped
function matcher(spec) {
  if (!_.isPlainObject(spec)) throw new Error('matcher is not an object');
  if (_.isEmpty(spec)) throw new Error('empty matcher');
  const tests = [];
  for (const [field, arg] of Object.entries(spec)) {
    if (['action', 'target', 'value'].includes(field) && !_.isPlainObject(arg)) throw new Error(`${field} is not an object`);
    if (['action', 'target', 'value'].includes(field) && _.isEmpty(arg)) throw new Error(`empty ${field}`);
    if (field === 'action') {
      for (const key of Object.keys(arg)) if (!['mtype', 'item'].includes(key)) throw new Error(`unsupported action.${key}`);
      // an empty mtype or item would drop its constraint and match every row
      if (_.has(arg, 'mtype') && (!_.isString(arg.mtype) || !arg.mtype)) throw new Error('action.mtype is not a string');
      if (_.has(arg, 'item') && (!strings(arg.item) || _.castArray(arg.item).includes(''))) throw new Error('action.item is not a string or list of strings');
      const items = _.castArray(arg.item || []);
      // a row saved before the box recorded action.mtype is matched on its item alone
      tests.push(row => (!arg.mtype || !row.action.mtype || row.action.mtype === arg.mtype) && (!items.length || items.includes(row.action.item)));
    } else if (field === 'target') {
      for (const key of Object.keys(arg)) {
        if (!['eq', 'prefix'].includes(key)) throw new Error(`unsupported target.${key}`);
        if (!_.isString(arg[key])) throw new Error(`target.${key} is not a string`);
        if (key === 'prefix' && !arg[key]) throw new Error('empty target.prefix');
      }
      tests.push(row => (_.isNil(arg.eq) || row.target === arg.eq) && (_.isNil(arg.prefix) || (_.isString(row.target) && row.target.startsWith(arg.prefix))));
    } else if (field === 'value') {
      for (const [path, cond] of Object.entries(arg)) {
        checkPath(path);
        if (!_.isPlainObject(cond)) throw new Error(`condition on ${path} is not an object`);
        if (_.isEmpty(cond)) throw new Error(`empty condition on ${path}`);
        for (const [op, opArg] of Object.entries(cond)) {
          if (!_.has(VALUE_OPS, op)) throw new Error(`unsupported operator ${op}`);
          if (!VALUE_ARGS[op](opArg)) throw new Error(`bad ${op} argument on ${path}`);
          tests.push(row => VALUE_OPS[op](values(row, path), opArg));
        }
      }
    } else if (field === 'diffHas') {
      if (!strings(arg)) throw new Error('diffHas is not a key or list of keys');
      const keys = _.castArray(arg);
      // a policy set's diff lists its changed keys, a network save's has its changed sections
      tests.push(row => { const diff = row.diff; const has = _.isArray(diff) ? diff : _.isPlainObject(diff) ? Object.keys(diff) : []; return keys.some(k => has.includes(k)) });
    } else throw new Error(`unsupported matcher ${field}`);
  }
  return row => tests.every(t => t(row));
}

const RULE_FLAGS = ['sameId', 'distinctId', 'adjacent', 'before'];
const MATCHERS = ['action', 'target', 'value', 'diffHas'];
// anchorLacks, followerLacks: a path of the anchor (follower) row that must not hold the linked value, so a link
// can say a value was added to or removed from a list (in action.value, not in origin, or the other way)
const LINK_KEYS = ['anchor', 'follower', 'anchorLacks', 'followerLacks'];
// label, source and notes only describe a rule, the shipped file leaves them out
const RULE_KEYS = ['id', 'anchor', 'followers', 'link', 'windowSec', ...RULE_FLAGS, 'label', 'source', 'notes'];

function compileRule(r) {
  if (!_.isPlainObject(r) || !_.isString(r.id) || !r.id || !_.isArray(r.followers) || !r.followers.length) throw new Error('incomplete rule');
  // a flag given as a string or number ("false" is truthy) or a window that is no finite number is a typo, not a rule
  if (!_.isNumber(r.windowSec) || !Number.isFinite(r.windowSec) || !(r.windowSec > 0)) throw new Error('no windowSec');
  for (const flag of RULE_FLAGS) if (_.has(r, flag) && !_.isBoolean(r[flag])) throw new Error(`${flag} is not true or false`);
  // a matcher belongs in anchor or followers: at the top it would constrain nothing
  for (const key of MATCHERS) if (_.has(r, key)) throw new Error(`${key} outside anchor and followers`);
  // a misspelt key (sameID) would drop its restriction
  for (const key of Object.keys(r)) if (!RULE_KEYS.includes(key)) throw new Error(`unsupported key ${key}`);
  // a link that is no list (false, "", one object) would leave the rule tied by sameId or adjacent alone
  if (_.has(r, 'link') && !_.isArray(r.link)) throw new Error('link is not a list');
  const link = r.link || [];
  for (const l of link) {
    if (!_.isPlainObject(l)) throw new Error('link is not an anchor and follower path pair');
    // a misspelt key would drop its restriction and link more rows than the rule says
    for (const key of Object.keys(l)) if (!LINK_KEYS.includes(key)) throw new Error(`unsupported link.${key}`);
    checkPath(l.anchor); checkPath(l.follower);
    if (_.has(l, 'anchorLacks')) checkPath(l.anchorLacks);
    if (_.has(l, 'followerLacks')) checkPath(l.followerLacks);
  }
  // without any tie a rule would join every row in its window
  if (!link.length && !r.sameId && !r.adjacent) throw new Error('no link, sameId or adjacent');
  if (r.sameId && r.distinctId) throw new Error('sameId and distinctId');
  return { id: r.id, anchor: matcher(r.anchor), followers: r.followers.map(matcher), link,
    sameId: r.sameId === true, distinctId: r.distinctId === true, adjacent: r.adjacent === true, before: r.before === true, windowSec: r.windowSec };
}

class ActionGrouper {
  constructor() {
    this.phones = new Map();
    this.compiledFrom = null;
    this.conf = null;
  }

  // the rules in use: config actionGroupRules when it is a version this box knows, the shipped file otherwise
  config() {
    const custom = fc.getConfig().actionGroupRules;
    const source = _.isPlainObject(custom) && custom.version === VERSION && _.isArray(custom.rules) ? custom : shipped;
    if (source === this.compiledFrom) return this.conf;
    // groups and activities opened under other rules or windows are dropped: a missed join, never a wrong one
    if (this.conf) this.phones = new Map();
    const rules = [];
    // the rules check rejects a second rule with an id already used: the first keeps it, so a name always
    // means one rule
    const ids = new Set();
    for (const r of source.rules) {
      const id = _.get(r, 'id');
      try {
        if (ids.has(id)) throw new Error('duplicate id');
        rules.push(compileRule(r));
      } catch (err) { log.warn('Skip action group rule', id, err.message) }
      if (_.isString(id)) ids.add(id);
    }
    const automatic = [];
    for (const m of _.castArray(source.automatic || [])) {
      try { automatic.push(matcher(m)) } catch (err) { log.warn('Skip automatic action matcher', err.message) }
    }
    const partOnly = [];
    for (const m of _.castArray(source.partOnly || [])) {
      try { partOnly.push(matcher(m)) } catch (err) { log.warn('Skip partOnly action matcher', err.message) }
    }
    const activity = Object.assign({}, shipped.activity, source.activity);
    const op = { enabled: _.get(source, 'op.enabled', _.get(shipped, 'op.enabled', true)) !== false };
    this.compiledFrom = source;
    this.conf = { rules, automatic, partOnly, activity, op, keepSec: _.max(rules.map(r => r.windowSec)) || 0 };
    log.info(`Action group rules: ${rules.length} of ${source.rules.length}, ${source === shipped ? 'shipped' : 'from config'}`);
    return this.conf;
  }

  // how far back load() has to read to rebuild the open groups and activities after a restart
  lookbackSec() {
    const conf = this.config();
    // the windows maxSec() hands out, so a zero or non-number in the table never shortens the replay
    const table = conf.activity.maxSec;
    const kinds = _.isPlainObject(table) ? Object.keys(table) : [];
    return Math.max(conf.keepSec, this.maxSec('default'), ...kinds.map(k => this.maxSec(k)));
  }

  // replays saved rows, oldest first, without changing them. A row whose saved group differs from the one
  // replay gives it (a rule saved it while op grouping was off, or the read cut its begin or its op's first
  // row) has links that lead to rows replay does not know: no rule takes it and no op stays open on it, so no
  // new row links to it
  load(rows) {
    // per phone, the ts a stale row's saved links name that replay has not reached: after the clock stepped
    // back, a row can link to one saved later (an activity's begin)
    const ahead = new Map();
    for (const row of rows) {
      const copy = _.cloneDeep(row);
      const saved = _.isPlainObject(_.get(copy, 'action.group')) ? copy.action.group : null;
      if (_.isPlainObject(copy.action)) { delete copy.action.group; delete copy.action.automatic; delete copy.action.partOnly }
      try {
        this.group(copy);
        const eid = _.get(copy, 'appInfo.eid');
        const phone = eid && this.phones.get(eid);
        const named = Boolean(phone && ahead.has(eid) && ahead.get(eid).has(Number(copy.ts)));
        if (!named && _.isEqual(_.get(copy, 'action.group', null), saved)) continue;
        copy[STALE] = true;
        const op = _.isPlainObject(copy.action) && this.op(copy);
        if (phone) {
          // readers also join the rows its saved links name, which carry no link of their own (followers), or
          // one replay may have made again (anchor): those rows and whatever replay grouped with them go stale too
          const linkedTs = saved ? _.compact([saved.anchor].concat(_.map(_.isArray(saved.followers) ? saved.followers : [], 'ts'))).map(Number) : [];
          for (const t of linkedTs) if (!phone.rows.some(e => e.ts === t)) {
            if (!ahead.has(eid)) ahead.set(eid, new Set());
            ahead.get(eid).add(t);
          }
          // a row a stale row named before replay reached it: it and its group go stale as it comes
          const roots = phone.rows.filter(e => linkedTs.includes(e.ts) || (named && e.row === copy)).map(e => e.root);
          if (named && !roots.length) roots.push(Number(copy.ts));
          // a linked row the row cache already dropped can still anchor an open op or activity, open or ended
          roots.push(...linkedTs);
          this.invalidate(phone, roots);
        }
        const g = phone && op && phone.ops.get(op.id);
        if (g && g.ts === Number(copy.ts)) phone.ops.delete(op.id);
      } catch (err) { }
    }
  }

  // no new row may link to a stale group: its rows, an op it opened, its activity, open or ended
  invalidate(phone, roots) {
    if (!roots.length) return;
    for (const e of phone.rows) if (roots.includes(e.root)) e.row[STALE] = true;
    for (const [id, o] of phone.ops) if (roots.includes(o.ts)) phone.ops.delete(id);
    if (phone.activity && roots.includes(phone.activity.ts)) phone.activity = null;
    for (const [id, a] of phone.closed) if (roots.includes(a.ts)) phone.closed.delete(id);
  }

  // a burst of ops, or of activities, from one phone keeps only the newest
  static remember(map, key, value) {
    map.delete(key);
    while (map.size >= MAX_OPS) map.delete(map.keys().next().value);
    map.set(key, value);
  }

  phone(eid) {
    if (!this.phones.has(eid)) this.phones.set(eid, { rows: [], activity: null, closed: new Map(), ops: new Map() });
    return this.phones.get(eid);
  }

  closeActivity(phone) {
    if (!phone.activity) return;
    // an end sent late, after the App restarts, still finds it
    ActionGrouper.remember(phone.closed, phone.activity.activityId, phone.activity);
    phone.activity = null;
  }

  // kind comes from the App: only the table's own positive numbers count, never an inherited key like __proto__
  static seconds(table, key) {
    if (!_.isPlainObject(table) || !Object.prototype.hasOwnProperty.call(table, key)) return undefined;
    const v = table[key];
    return Number.isFinite(v) && v > 0 ? v : undefined;
  }

  maxSec(kind) {
    const activity = this.config().activity;
    return ActionGrouper.seconds(activity.maxSec, kind) || ActionGrouper.seconds(activity.maxSec, 'default') || 1200;
  }

  idleSec(kind) {
    const activity = this.config().activity;
    return ActionGrouper.seconds(activity.idleSecByKind, kind) || activity.idleSec;
  }

  // the op the App tagged the row with, when grouping by op is on and its id is usable
  op(row) {
    if (!this.config().op.enabled) return null;
    const op = row.action.op;
    return _.isPlainObject(op) && _.isString(op.id) && op.id ? op : null;
  }

  // sets row.action.group (and action.automatic, action.partOnly) from the rows of the same phone before it; rows come in ts order
  group(row) {
    const eid = _.get(row, 'appInfo.eid');
    if (!eid || !_.isPlainObject(row.action) || row.action.autoTriggered) return;
    const conf = this.config();
    const ts = Number(row.ts);
    const phone = this.phone(eid);
    const item = row.action.item;

    const forget = ts - Math.max(conf.keepSec, 0);
    while (phone.rows.length && (phone.rows[0].ts < forget || phone.rows.length >= MAX_ROWS)) phone.rows.shift();
    // an end the App sends on its next launch, after the box closed the activity
    for (const [id, a] of phone.closed) if (a.deadline + 3600 < ts) phone.closed.delete(id);
    const act = phone.activity;
    if (act && (ts > act.deadline || ts - act.lastTs > this.idleSec(act.kind))) this.closeActivity(phone);
    for (const [id, o] of phone.ops) if (ts > o.deadline) phone.ops.delete(id);

    // the App sends these without a tap, they never join a user's group
    if (conf.automatic.some(m => m(row))) {
      row.action.automatic = true;
      return;
    }

    const op = this.op(row);
    // op: the row belongs to a named op, so no rule links it
    const entry = { row, ts, id: row.id, root: ts, op: Boolean(op && op.name) };
    const value = _.isPlainObject(row.action.value) ? row.action.value : {};
    if (item === 'activity:begin') {
      this.closeActivity(phone);
      if (row.success !== false && !_.isNil(value.activityId)) {
        const kind = String(value.kind || '');
        phone.activity = { ts, activityId: String(value.activityId), kind, deadline: ts + this.maxSec(kind), lastTs: ts };
        // the flow's own op: its rows join the begin row even after the activity closes
        if (op && op.name) ActionGrouper.remember(phone.ops, op.id, { ts, name: op.name, deadline: ts + this.maxSec(kind) });
      }
      phone.rows.push(entry);
      return;
    }
    if (item === 'activity:end') {
      const id = String(value.activityId);
      const a = phone.activity && phone.activity.activityId === id ? phone.activity : phone.closed.get(id);
      // an end without its begin is ignored, it is no part of another flow
      if (!a) return;
      row.action.group = { anchor: a.ts, rule: `activity:${a.kind}` };
      entry.root = a.ts;
      if (a === phone.activity) phone.activity = null;
      phone.closed.delete(id);
      // only the activity's own op closes with it
      if (op && phone.ops.has(op.id) && phone.ops.get(op.id).ts === a.ts) phone.ops.delete(op.id);
      phone.rows.push(entry);
      return;
    }
    // a row the App says belongs to another action stays out of the activity
    const own = op && phone.ops.get(op.id);
    const otherOp = op && op.name && phone.activity && !(own && own.ts === phone.activity.ts && own.name === op.name);
    if (phone.activity && !otherOp) {
      row.action.group = { anchor: phone.activity.ts, rule: `activity:${phone.activity.kind}` };
      phone.activity.lastTs = ts;
      entry.root = phone.activity.ts;
      phone.rows.push(entry);
      return;
    }

    if (op && op.name) {
      let g = phone.ops.get(op.id);
      // one id sent under two names is no single action: the row stands alone
      if (g && g.name !== op.name) {
        phone.rows.push(entry);
        return;
      }
      if (!g) {
        const kind = op.name.startsWith('activity:') ? op.name.substring('activity:'.length) : 'default';
        g = { ts, name: op.name, deadline: ts + this.maxSec(kind) };
        ActionGrouper.remember(phone.ops, op.id, g);
      }
      // the first row anchors to itself, so a group of one row is named too
      row.action.group = { anchor: g.ts, rule: g.name };
      entry.root = g.ts;
      phone.rows.push(entry);
      return;
    }

    // a request the App sends only as a step of another action: readers hide it when no rule joins it to more,
    // the rules still link it either way. A row of an activity or a named op is named by the App, never hidden
    if (conf.partOnly.some(m => m(row))) row.action.partOnly = true;

    const rows = phone.rows;
    const prev = _.last(rows);
    // distinctId: the follower came in another request than the anchor; a row without an id can't tell
    const apart = (a, b) => !_.isNil(a) && !_.isNil(b) && a !== b;
    const linked = (rule, anchorRow, followerRow) => rule.link.some(l => {
      const anchorValues = values(anchorRow, l.anchor);
      const lacks = (l.anchorLacks ? values(anchorRow, l.anchorLacks) : []).concat(l.followerLacks ? values(followerRow, l.followerLacks) : []);
      return values(followerRow, l.follower).some(v => anchorValues.some(a => same(a, v)) && !lacks.some(x => same(x, v)));
    });
    // a rule links rows before this one, after a clock stepped back a cached row can be later; a row of an
    // activity or a marker stays with its activity
    const usable = (r) => r.ts <= ts && !r.op && !r.row[STALE] && !_.startsWith(r.row.action.item, 'activity:') && !_.startsWith(_.get(r.row, 'action.group.rule'), 'activity:');

    // the first rule in file order that links this row, as a follower of an anchor before it, or as an
    // anchor that rows came before
    for (const rule of conf.rules) {
      let anchor = null;
      if (rule.followers.some(m => m(row))) {
        // the newest anchor in the window
        for (let i = rows.length - 1; i >= 0; i--) {
          const a = rows[i];
          if (ts - a.ts > rule.windowSec) break;
          if (!usable(a) || !rule.anchor(a.row)) continue;
          if (rule.sameId && a.id !== row.id) continue;
          if (rule.distinctId && !apart(a.id, row.id)) continue;
          // the next row from the phone after the group's last one
          if (rule.adjacent && !(prev && prev.root === a.root)) continue;
          if (rule.link.length && !linked(rule, a.row, row)) continue;
          anchor = a;
          break;
        }
      }
      const followers = [];
      if (rule.before && rule.anchor(row)) {
        for (let i = rows.length - 1; i >= 0; i--) {
          const f = rows[i];
          if (ts - f.ts > rule.windowSec) break;
          const ok = usable(f) && rule.followers.some(m => m(f.row)) && (!rule.sameId || f.id === row.id) && (!rule.distinctId || apart(f.id, row.id)) &&
            (!rule.link.length || linked(rule, row, f.row));
          // adjacent: only the run of rows right before this one
          if (!ok) { if (rule.adjacent) break; continue; }
          followers.push(f);
        }
      }
      if (!anchor && !followers.length) continue;
      if (anchor) {
        row.action.group = { anchor: anchor.ts, rule: rule.id };
        entry.root = anchor.root;
      }
      if (followers.length) {
        row.action.group = Object.assign({}, row.action.group, { followers: _.sortBy(followers.map(f => ({ ts: f.ts, rule: rule.id })), 'ts') });
        // one group in memory too, as readers join them: a later adjacent row sees it
        const roots = followers.map(f => f.root);
        for (const r of rows) if (roots.includes(r.root)) r.root = entry.root;
      }
      break;
    }
    rows.push(entry);
  }
}

module.exports = ActionGrouper;
module.exports.values = values;
module.exports.compileRule = compileRule;
