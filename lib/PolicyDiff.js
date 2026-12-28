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

const _ = require('lodash');
const Constants = require('../net2/Constants.js');

// unset, the same as util.js difference() counts it at the top level
const isDefault = v => v === undefined || v === null || v === false || v === '';

// the policy keys whose id lists the set policy handler stores as strings
const TAG_POLICY_KEYS = Object.values(Constants.TAG_TYPE_MAP).map(c => c.policyKey);

// the request as the set policy handler stores it: tag id lists as strings, so [5] and ["5"] are one value
function storedForm(value) {
  if (!_.isPlainObject(value)) return value;
  return _.mapValues(value, (v, k) => TAG_POLICY_KEYS.includes(k) && _.isArray(v) ? v.map(String) : v);
}

// the request's value against the stored one. A top-level key keeps util.js difference(): false, null, "" and
// missing are one value. Inside an object only an equal value is the same: consumers tell a sub-key sent as
// false from a missing one (networkApiAccess, default-on notify types, MonitorablePolicyPlugin), and a policy
// state null is disabled where false is unset (SafeSearchPlugin, DNSCryptPlugin). A sub-key only the stored
// object has is a change, the request dropped it (a speed test back on the automatic server)
function same(sent, stored, nested = false) {
  if (!nested && isDefault(sent) && isDefault(stored)) return true;
  if (_.isPlainObject(sent) && _.isPlainObject(stored))
    return _.union(Object.keys(sent), Object.keys(stored)).every(k => same(sent[k], stored[k], true));
  return _.isEqual(sent, stored);
}

// the keys of a set policy request that change the stored policy (firecommit#3550). A key never stored compares
// against the policy's default (the target's defaultPolicy()), so the App's first full write to a device, group
// or network lists only what it changes, not every key it sends.
// merged: keys whose setter merges the request into the stored object, a sub-key only stored stays as it is.
// decided: keys a processor stores elsewhere, with whether the request changes them
function policyDifference(value, stored, defaults, { merged = [], decided = {} } = {}) {
  if (!_.isPlainObject(value)) return [];
  const has = (o, k) => _.isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
  return Object.keys(value).filter(k => {
    if (has(decided, k)) return Boolean(decided[k]);
    const before = has(stored, k) ? stored[k] : has(defaults, k) ? defaults[k] : undefined;
    const after = merged.includes(k) && has(stored, k) && _.isPlainObject(stored[k]) && _.isPlainObject(value[k])
      ? Object.assign({}, stored[k], value[k]) : value[k];
    return !same(after, before);
  });
}

module.exports = { policyDifference, storedForm };
