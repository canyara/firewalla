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

const chai = require('chai');
const expect = chai.expect;
const fc = require('../net2/config.js');
const ActionGrouper = require('../lib/ActionGrouper.js');
const shipped = require('../lib/action_group_rules.json');

const row = (ts, item, value, more = {}) => Object.assign({ ts, id: `id-${ts}`, target: '0.0.0.0', appInfo: { eid: 'phone-a' },
  action: Object.assign({ mtype: 'cmd', item, value }, more.action) }, _.omit(more, 'action'));
const _ = require('lodash');

describe('ActionGrouper', () => {
  let getConfig;
  let rules;
  const withRules = (list, extra = {}) => { rules = Object.assign({ version: 1, rules: list }, extra) };
  before(() => {
    getConfig = fc.getConfig;
    fc.getConfig = () => Object.assign({}, getConfig(), rules ? { actionGroupRules: rules } : {});
  });
  after(() => { fc.getConfig = getConfig });
  beforeEach(() => { rules = null });

  it('compiles every shipped rule', () => {
    const g = new ActionGrouper();
    expect(g.config().rules.length).to.equal(shipped.rules.length);
  });

  it('skips nothing in the shipped file', () => {
    const conf = new ActionGrouper().config();
    expect(conf.rules.map(r => r.id)).to.eql(shipped.rules.map(r => r.id));
    expect(conf.automatic.length).to.equal(shipped.automatic.length);
    expect(conf.partOnly.length).to.equal(shipped.partOnly.length);
  });

  it('joins a device set carrying the new group uid to the group created before it', () => {
    const g = new ActionGrouper();
    const create = row(100, 'tag:create', { name: 'Kids', obj: { type: 'group' } }, { action: { objectId: { uid: '5' } } });
    const add = row(103, 'policy', { tags: [5] }, { target: 'AA:BB:CC:DD:EE:01', action: { mtype: 'set' }, diff: ['tags'] });
    const other = row(104, 'policy', { tags: [6] }, { target: 'AA:BB:CC:DD:EE:02', action: { mtype: 'set' } });
    const otherPhone = row(105, 'policy', { tags: [5] }, { target: 'AA:BB:CC:DD:EE:03', action: { mtype: 'set' }, appInfo: { eid: 'phone-b' } });
    [create, add, other, otherPhone].forEach(r => g.group(r));
    expect(create.action).to.not.have.property('group');
    expect(add.action.group).to.eql({ anchor: 100, rule: 'create-group-with-devices' });
    expect(other.action).to.not.have.property('group'); // no common value
    expect(otherPhone.action).to.not.have.property('group'); // another phone
  });

  it('leaves an alarm action sent again after a failure as a row of its own', () => {
    const g = new ActionGrouper();
    const failed = row(100, 'alarm:block', { alarmID: '7', info: { target: 'youtube.com' } }, { success: false });
    const again = row(110, 'alarm:block', { alarmID: '8', info: { target: 'youtube.com' } });
    [failed, again].forEach(r => g.group(r));
    expect(failed.action).to.not.have.property('group');
    expect(again.action).to.not.have.property('group');
  });

  describe('shipped rules do not misname', () => {
    const set = (ts, item, value, more = {}) => row(ts, item, value, Object.assign({}, more, { action: Object.assign({ mtype: 'set' }, more.action) }));
    // the activities readers build from the rows' links, named as readers name them: a names entry whose rules
    // all linked it, else its one rule, else the first rule in file order that linked its earliest row
    const activities = (rows) => {
      const g = new ActionGrouper();
      rows.forEach(r => g.group(r));
      const parent = {};
      const find = x => (parent[x] === undefined || parent[x] === x ? (parent[x] = x) : (parent[x] = find(parent[x])));
      const rulesOf = {};
      const join = (a, b, rule) => { parent[find(a)] = find(b); for (const t of [a, b]) (rulesOf[t] = rulesOf[t] || new Set()).add(rule) };
      for (const r of rows) {
        find(r.ts);
        const gr = r.action.group;
        if (!gr) continue;
        if (gr.anchor !== undefined) join(r.ts, gr.anchor, gr.rule);
        for (const f of gr.followers || []) join(r.ts, f.ts, f.rule);
      }
      const order = shipped.rules.map(x => x.id);
      return Object.values(_.groupBy(rows.map(r => r.ts), find)).filter(ts => ts.length > 1).map(ts => {
        const linked = _.uniq(_.flatMap(ts, t => [...(rulesOf[t] || [])]));
        const entry = (shipped.names || []).find(n => n.allOf.every(a => linked.includes(a)));
        const first = _.sortBy([...rulesOf[_.min(ts)]], id => order.indexOf(id))[0];
        return { ts: _.sortBy(ts), name: entry ? entry.id : linked.length === 1 ? linked[0] : first };
      });
    };
    const nameOf = (acts, ts) => _.get(acts.find(a => a.ts.includes(ts)), 'name', null);
    const activityOf = (acts, ts) => _.get(acts.find(a => a.ts.includes(ts)), 'ts', [ts]);

    it('has no rule for magic-mode-only pages or an MSP add retry', () => {
      expect(_.intersection(shipped.rules.map(r => r.id), ['msp-add-box-retry', 'dev-reset-booting-flag',
        'dev-rekey-toggle', 'dev-delete-all-vips', 'tweaks-reset-safe-launch'])).to.eql([]);
      // Tweaks -> Reset Safe Launch
      const tweaks = activities([row(500, 'resetBootingComplete', {}), set(500.4, 'mode', { mode: 'none' })]);
      expect(tweaks).to.eql([]);
      // remote support on, then off 70 s later with a failed cloud remove
      const msp = 'msp-1';
      const acts = activities([
        set(3000, 'guardian.business', { id: msp, name: 'Firewalla Support', alias: 'support' }, { id: 'm-1' }),
        row(3000.1, 'setAndStartGuardianService', { id: msp, alias: 'support', server: 'https://my.firewalla.com' }, { id: 'm-1' }),
        row(3000.2, 'enableWebToken', {}, { id: 'm-1' }),
        row(3070, 'enableWebToken', {}),
        row(3072, 'resetGuardian', { mspId: msp }),
      ]);
      expect(activityOf(acts, 3072)).to.eql([3072]);
    });

    it('names the WAN latency test change neutrally, turning it off included', () => {
      const off = activities([
        row(1000, 'enableFeature', { featureName: 'network_monitor' }),
        set(1000.6, 'policy', { network_monitor: { state: false, config: { '8.8.8.8': { ping: { sampleCount: 600, sampleInterval: 900, profile_id: '0' } } } } }, { diff: ['network_monitor'] }),
      ]);
      expect(off).to.eql([{ ts: [1000, 1000.6], name: 'wan-latency-test-set' }]);
      const on = activities([
        row(990, 'sampleOnce', { target: '1.1.1.1', save_result: false }),
        row(1000, 'enableFeature', { featureName: 'network_monitor' }),
        set(1002, 'policy', { network_monitor: { state: true, config: { '1.1.1.1': {} } } }, { diff: ['network_monitor'] }),
      ]);
      expect(on).to.eql([{ ts: [990, 1000, 1002], name: 'wan-latency-test-set' }]);
    });

    it('names a plain VPN Client profile connect a connect, not a device turn-on', () => {
      const multi = { vpnClient: { multiClients: [{ state: true, type: 'wireguard', wireguard: { profileId: 'wg_home' } }] } };
      const page = activities([
        row(2000, 'startVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
        set(2002, 'policy', multi, { origin: { vpnClient: { multiClients: [] } }, diff: ['vpnClient'] }),
      ]);
      expect(page).to.eql([{ ts: [2000, 2002], name: 'vpn-client-multi-connect' }]);
      // the device shortcut still groups all three rows as a device turn-on
      const shortcut = activities([
        row(2000, 'startVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
        set(2001, 'policy', { vpnClient: { state: true, profileId: 'wg_home' } }, { target: 'AA:BB:CC:00:00:01', origin: { vpnClient: { state: false } }, diff: ['vpnClient'] }),
        set(2002, 'policy', multi, { origin: { vpnClient: { multiClients: [] } }, diff: ['vpnClient'] }),
      ]);
      expect(shortcut).to.eql([{ ts: [2000, 2001, 2002], name: 'device-vpn-client-turn-on' }]);
    });

    it('names no VPN client save that stops a profile a connect, nor one that keeps it on a disconnect', () => {
      const entry = (profileId, state) => ({ state, type: 'wireguard', wireguard: { profileId } });
      // the box starts a client only for state true (HostManager vpnClient): a save with the profile off stops it
      for (const state of [false, 0, '0']) {
        const stop = activities([
          row(2000, 'startVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
          set(2002, 'policy', { vpnClient: { multiClients: [entry('wg_home', state)] } }, { origin: { vpnClient: { multiClients: [entry('wg_home', true)] } }, diff: ['vpnClient'] }),
        ]);
        expect(_.map(stop, 'name'), JSON.stringify(state)).to.not.include('vpn-client-multi-connect');
      }
      // a stop, then a save that still lists the profile on: the App's disconnect drops it from the list
      const kept = activities([
        row(3000, 'stopVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
        set(3002, 'policy', { vpnClient: { multiClients: [entry('wg_home', true)] } }, { origin: { vpnClient: { multiClients: [entry('wg_home', true)] } }, diff: ['vpnClient'] }),
      ]);
      expect(_.map(kept, 'name')).to.not.include('vpn-client-multi-disconnect');
      // the App's own disconnect of the last client still is one
      const off = activities([
        row(4000, 'stopVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
        set(4002, 'policy', { vpnClient: { multiClients: [] } }, { origin: { vpnClient: { multiClients: [entry('wg_home', true)] } }, diff: ['vpnClient'] }),
      ]);
      expect(off).to.eql([{ ts: [4000, 4002], name: 'vpn-client-multi-disconnect' }]);
    });

    // FWVPNClientHelper -multiVPNClientDisconn: stopVpnClient, then the list without the profile
    it('names turning off one of several VPN clients a disconnect, and the remaining list no connect', () => {
      const entry = profileId => ({ state: true, type: 'wireguard', wireguard: { profileId } });
      const list = (...ids) => ({ vpnClient: { multiClients: ids.map(entry) } });
      const oneOfThree = activities([
        row(1000, 'stopVpnClient', { profileId: 'b', type: 'wireguard' }),
        set(1002, 'policy', list('a', 'c'), { origin: list('a', 'b', 'c'), diff: ['vpnClient'] }),
      ]);
      expect(oneOfThree).to.eql([{ ts: [1000, 1002], name: 'vpn-client-multi-disconnect' }]);
      // F8: the remaining list keeps a on; applying a to a device 4 s later is another action
      const thenDevice = activities([
        row(2000, 'stopVpnClient', { profileId: 'b', type: 'wireguard' }),
        set(2002, 'policy', list('a'), { origin: list('a', 'b'), diff: ['vpnClient'] }),
        set(2006, 'policy', { vpnClient: { state: true, profileId: 'a' } }, { target: 'AA:BB:CC:00:00:01', origin: { vpnClient: { state: false } }, diff: ['vpnClient'] }),
      ]);
      expect(_.map(thenDevice, 'name')).to.not.include('vpn-client-multi-connect');
      expect(nameOf(thenDevice, 2000)).to.equal('vpn-client-multi-disconnect');
      expect(activityOf(thenDevice, 2000)).to.not.include(2006);
    });

    // FWVPNClientHelper -multiVPNClientConn: startVpnClient, device commits, then the list with the profile added
    it('names turning on a VPN client while others are on a connect', () => {
      const entry = profileId => ({ state: true, type: 'wireguard', wireguard: { profileId } });
      const list = (...ids) => ({ vpnClient: { multiClients: ids.map(entry) } });
      const acts = activities([
        row(1000, 'startVpnClient', { profileId: 'c', type: 'wireguard' }),
        set(1002, 'policy', { vpnClient: { state: true, profileId: 'c' } }, { target: 'AA:BB:CC:00:00:01', origin: { vpnClient: { state: false } }, diff: ['vpnClient'] }),
        set(1003, 'policy', list('a', 'b', 'c'), { origin: list('a', 'b'), diff: ['vpnClient'] }),
      ]);
      expect(acts).to.eql([{ ts: [1000, 1002, 1003], name: 'device-vpn-client-turn-on' }]);
      const page = activities([
        row(2000, 'startVpnClient', { profileId: 'c', type: 'wireguard' }),
        set(2003, 'policy', list('a', 'b', 'c'), { origin: list('a', 'b'), diff: ['vpnClient'] }),
      ]);
      expect(page).to.eql([{ ts: [2000, 2003], name: 'vpn-client-multi-connect' }]);
      // a save that lists a profile already on did not connect it
      const again = activities([
        row(3000, 'startVpnClient', { profileId: 'a', type: 'wireguard' }),
        set(3003, 'policy', list('a', 'b'), { origin: list('a', 'b'), diff: ['vpnClient'] }),
      ]);
      expect(_.map(again, 'name')).to.not.include('vpn-client-multi-connect');
    });

    it('names no box commit with notifications off a Send Alarm Only', () => {
      const commit = state => set(1002, 'policy', { notify: { state, ALARM_GAME: false }, vpn: { state: false } }, { diff: ['vpn'] });
      for (const state of [0, false]) {
        const acts = activities([row(1000, 'enableFeature', { featureName: 'game' }), commit(state)]);
        expect(_.map(acts, 'name'), JSON.stringify(state)).to.not.include('alarm-category-alarm-only');
      }
      const alarmOnly = set(1002, 'policy', { notify: { state: 1, ALARM_GAME: false }, vpn: { state: false } }, { diff: ['notify', 'vpn'] });
      expect(activities([row(1000, 'enableFeature', { featureName: 'game' }), alarmOnly])).to.eql([{ ts: [1000, 1002], name: 'alarm-category-alarm-only' }]);
    });

    // FWAlarmUtility -getAlarmFeatureName: and -getNotifKey: of each alarm type Send Alarm Only reaches from muted
    const ALARM_NOTIFY_KEYS = { cyber_security: ['ALARM_INTEL', 'ALARM_BRO_NOTICE', 'ALARM_CUSTOMIZED_SECURITY'], large_upload: ['ALARM_BEHAVIOR'],
      large_upload_2: ['ALARM_LARGE_UPLOAD_2'], game: ['ALARM_GAME'], video: ['ALARM_VIDEO'], new_device: ['ALARM_NEW_DEVICE'], porn: ['ALARM_PORN'],
      vpn_client_connection: ['ALARM_VPN_CLIENT_CONNECTION'], alarm_upnp: ['ALARM_UPNP'], device_online: ['ALARM_DEVICE_BACK_ONLINE'],
      device_offline: ['ALARM_DEVICE_OFFLINE'], abnormal_bandwidth_usage: ['ALARM_ABNORMAL_BANDWIDTH_USAGE'], vpn_disconnect: ['ALARM_VPN_DISCONNECT'],
      vpn_restore: ['ALARM_VPN_RESTORE'], dual_wan: ['ALARM_DUAL_WAN'] };

    it('names Send Alarm Only only from a commit that turns the type\'s own notify keys off', () => {
      const commit = (value, origin) => set(1002, 'policy', { notify: Object.assign({ state: 1 }, value) }, { origin: { notify: Object.assign({ state: 1 }, origin) }, diff: ['notify'] });
      const off = keys => _.fromPairs(keys.map(k => [k, false]));
      for (const [featureName, keys] of Object.entries(ALARM_NOTIFY_KEYS)) {
        // the App sends all the type's keys false; they were on (true or never stored)
        for (const origin of [{}, _.fromPairs(keys.map(k => [k, true]))]) {
          const acts = activities([row(1000, 'enableFeature', { featureName }), commit(off(keys), origin)]);
          expect(acts, `${featureName} ${JSON.stringify(origin)}`).to.eql([{ ts: [1000, 1002], name: 'alarm-category-alarm-only' }]);
        }
        // another type's keys turned off, the type's own left as they were
        const other = featureName === 'game' ? ['ALARM_PORN'] : ['ALARM_GAME'];
        const acts = activities([row(1000, 'enableFeature', { featureName }), commit(off(other), {})]);
        expect(_.map(acts, 'name'), featureName).to.not.include('alarm-category-alarm-only');
      }
      // F7: Game on with notification (a single enableFeature) while its key was already off, then Porn notifications on
      const pornOn = commit({ ALARM_GAME: false, ALARM_PORN: true }, { ALARM_GAME: false, ALARM_PORN: false });
      expect(_.map(activities([row(1000, 'enableFeature', { featureName: 'game' }), pornOn]), 'name')).to.not.include('alarm-category-alarm-only');
      const zero = commit({ ALARM_GAME: false, ALARM_PORN: true }, { ALARM_GAME: 0, ALARM_PORN: false });
      expect(_.map(activities([row(1000, 'enableFeature', { featureName: 'game' }), zero]), 'name')).to.not.include('alarm-category-alarm-only');
    });

    // FWAlarmTuningCategoryViewController -turnOffNotification: from muted, Send Alarm Only turns the type's notify
    // keys off; a box commit that leaves notify as it was is another action
    it('names no box commit that leaves notify unchanged a Send Alarm Only', () => {
      const other = set(1002, 'policy', { notify: { state: 1, ALARM_GAME: false }, vpn: { state: false } }, { diff: ['vpn'] });
      const acts = activities([row(1000, 'enableFeature', { featureName: 'game' }), other]);
      expect(_.map(acts, 'name')).to.not.include('alarm-category-alarm-only');
    });

    // FWBox -commitData and -setAdBlockMode: the App's adblock_ext always has one mode "on"
    it('names Ad Block on with a mode only from a commit that turns a mode on', () => {
      const mode = userconfig => set(1001, 'policy', { adblock_ext: { fastmode: true, userconfig } }, { diff: ['adblock_ext'] });
      expect(activities([row(1000, 'enableFeature', { featureName: 'adblock' }), mode({ ads: 'on' })])).to.eql([{ ts: [1000, 1001], name: 'adblock-enable-with-mode' }]);
      const off = activities([row(1000, 'enableFeature', { featureName: 'adblock' }), mode({ ads: 'off' })]);
      expect(_.map(off, 'name')).to.not.include('adblock-enable-with-mode');
    });

    // every App box commit carries the whole box policy: adblock_ext and notify ride along unchanged. The App sends the
    // commit of these flows only when the mode or the notify key changes (FWBox -setAdBlockMode: returns early, -commitData
    // is nil when nothing is dirty; -turnOnAlarmOnly: checks isNotifEnable)
    it('names no box commit that leaves the key unchanged an Ad Block mode or data plan alarm setting', () => {
      const adblock = row(1000, 'enableFeature', { featureName: 'adblock' });
      const mode = (userconfig, diff) => set(1001, 'policy', { adblock_ext: { fastmode: true, userconfig }, safeSearch: { state: true } }, { diff });
      expect(activities([adblock, mode({ ads: 'on' }, ['adblock_ext'])])).to.eql([{ ts: [1000, 1001], name: 'adblock-enable-with-mode' }]);
      expect(activities([adblock, mode({ 'ads-adv': 'on' }, ['adblock_ext'])])).to.eql([{ ts: [1000, 1001], name: 'adblock-strict' }]);
      for (const userconfig of [{ ads: 'on' }, { 'ads-adv': 'on' }]) {
        const names = _.map(activities([adblock, mode(userconfig, ['safeSearch'])]), 'name');
        expect(names, JSON.stringify(userconfig)).to.not.include('adblock-enable-with-mode');
        expect(names, JSON.stringify(userconfig)).to.not.include('adblock-strict');
      }
      // F6: Ad Block on with its mode, then SafeSearch on 3 s later
      const safeSearch = activities([adblock, mode({ ads: 'on' }, ['adblock_ext']),
        set(1004, 'policy', { adblock_ext: { fastmode: true, userconfig: { ads: 'on' } }, safeSearch: { state: true } }, { diff: ['safeSearch'] })]);
      expect(activityOf(safeSearch, 1000)).to.eql([1000, 1001]);

      const plan = row(2000, 'enableFeature', { featureName: 'data_plan_alarm' });
      const notify = (value, origin, diff) => set(2001, 'policy', { notify: Object.assign({ state: 1 }, value) }, { origin: { notify: Object.assign({ state: 1 }, origin) }, diff });
      const KEY = 'ALARM_OVER_DATA_PLAN_USAGE';
      for (const [value, origin] of [[false, undefined], [false, true], [true, false], [0, true], [1, 0]]) {
        const acts = activities([plan, notify({ [KEY]: value }, origin === undefined ? {} : { [KEY]: origin }, ['notify'])]);
        expect(acts, `${value} from ${origin}`).to.eql([{ ts: [2000, 2001], name: 'data-plan-alarm-setting' }]);
      }
      for (const [value, origin, diff] of [[false, true, ['vpn']], [false, false, ['notify']], [true, true, ['notify']], [true, undefined, ['notify']]]) {
        const acts = activities([plan, notify({ [KEY]: value }, origin === undefined ? {} : { [KEY]: origin }, diff)]);
        expect(_.map(acts, 'name'), `${value} from ${origin} ${diff}`).to.not.include('data-plan-alarm-setting');
      }
    });

    // netbot deleteOvpnProfile throws for a running profile: the box records success false (code 400)
    it('names no stop after a failed profile delete a profile delete', () => {
      const acts = activities([
        row(1000, 'deleteOvpnProfile', { profileId: 'nordUS' }, { success: false }),
        row(1005, 'stopVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
      ]);
      expect(_.map(acts, 'name')).to.not.include('vpn-client-profile-delete');
    });

    it('names an edit of a VPN client profile an update, a plain delete or save not', () => {
      const multi = state => ({ vpnClient: { multiClients: state ? [{ state: true, type: 'openvpn', openvpn: { profileId: 'nordUS' } }] : [] } });
      // edit a connected 3rd-party profile: disconnect, delete, save under the same profileId, connect again
      const edit = activities([
        row(1000, 'stopVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
        set(1003, 'policy', multi(false), { origin: multi(true), diff: ['vpnClient'] }),
        row(1004, 'deleteOvpnProfile', { profileId: 'nordUS' }),
        row(1005, 'saveOvpnProfile', { profileId: 'nordUS', type: 'openvpn', settings: { subtype: '3rdparty' } }),
        row(1008, 'startVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
        set(1012, 'policy', multi(true), { origin: multi(false), diff: ['vpnClient'] }),
      ]);
      expect(nameOf(edit, 1004)).to.equal('vpn-client-profile-update');
      expect(activityOf(edit, 1004)).to.include.members([1000, 1003, 1004, 1005]);
      // legacy box: the selected profile is cleared first
      const legacy = activities([
        set(2000, 'policy', { vpnClient: { state: false, openvpn: { profileId: 'nordUS' } } }, { origin: { vpnClient: { state: true, openvpn: { profileId: 'nordUS' } } }, diff: ['vpnClient'] }),
        row(2002, 'stopVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
        row(2005, 'deleteOvpnProfile', { profileId: 'nordUS' }),
        row(2006, 'saveOvpnProfile', { profileId: 'nordUS', type: 'openvpn' }),
      ]);
      expect(nameOf(legacy, 2005)).to.equal('vpn-client-profile-update');
      // a plain delete stays a delete
      const del = activities([
        row(3000, 'policy:delete', { policyID: '9' }, { origin: { pid: '9', type: 'net', action: 'allow', purpose: 'vpn_nordUS' } }),
        row(3002, 'stopVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
        row(3003, 'deleteOvpnProfile', { profileId: 'nordUS' }),
      ]);
      expect(del).to.eql([{ ts: [3000, 3002, 3003], name: 'vpn-client-profile-delete' }]);
      // a new profile saved right after another one was deleted is no update
      const other = activities([
        row(4000, 'stopVpnClient', { profileId: 'nordUS', type: 'openvpn' }),
        row(4001, 'deleteOvpnProfile', { profileId: 'nordUS' }),
        row(4003, 'saveOvpnProfile', { profileId: 'proton1', type: 'openvpn' }),
      ]);
      expect(_.map(other, 'name')).to.not.include('vpn-client-profile-update');
      expect(activityOf(other, 4003)).to.eql([4003]);
      expect(activities([row(5000, 'saveOvpnProfile', { profileId: 'nordUS', type: 'openvpn' })])).to.eql([]);
    });

    it('names only separate requests a Content Filtering exclusion removal', () => {
      const scope = ['AA:BB:CC:00:00:01'];
      const bypass = (pid, target, affected) => ({ pid, type: 'category', action: 'bypass', target, purpose: 'family', scope, affectedPids: [affected] });
      const linkedBy = rows => _.uniq(_.flatMap(rows, r => [_.get(r, 'action.group.rule'), ..._.map(_.get(r, 'action.group.followers', []), 'rule')]).filter(Boolean));
      // a category change rebuilds the bypass rules of an excluded device in the same request (s2/f1)
      const rebuildRows = [
        row(1000, 'policy:delete', { policyID: '201' }, { id: 'rb-1', origin: bypass('201', 'porn', '101') }),
        row(1000.1, 'policy:delete', { policyID: '202' }, { id: 'rb-1', origin: bypass('202', 'gamble', '102') }),
        row(1000.2, 'policy:create', _.omit(bypass('', 'porn', '101'), 'pid'), { id: 'rb-1' }),
        row(1000.3, 'policy:create', _.omit(bypass('', 'gamble', '102'), 'pid'), { id: 'rb-1' }),
      ];
      const rebuild = activities(rebuildRows);
      expect(_.map(rebuild, 'name')).to.not.include('device-family-remove-exclusion');
      expect(linkedBy(rebuildRows)).to.not.include('device-family-remove-exclusion');
      // the same rebuild once nothing is excluded any more: only the deletes, in one request
      const deletesOnly = activities([
        row(1500, 'policy:delete', { policyID: '201' }, { id: 'rb-2', origin: bypass('201', 'porn', '101') }),
        row(1500.1, 'policy:delete', { policyID: '202' }, { id: 'rb-2', origin: bypass('202', 'gamble', '102') }),
      ]);
      expect(_.map(deletesOnly, 'name')).to.not.include('device-family-remove-exclusion');
      // nor the deletes of a device moving into a group, which never delete bypass rules (deleteHostAllPolicyAsync)
      expect(_.map(deletesOnly, 'name')).to.not.include('device-rules-delete-all');
      // Remove Exclusion on the device: one policy:delete request per bypass rule
      const remove = activities([
        row(2000, 'policy:delete', { policyID: '201' }, { id: 'rm-1', origin: bypass('201', 'porn', '101') }),
        row(2000.4, 'policy:delete', { policyID: '202' }, { id: 'rm-2', origin: bypass('202', 'gamble', '102') }),
        row(2000.8, 'policy:delete', { policyID: '203' }, { id: 'rm-3', origin: bypass('203', 'social', '103') }),
      ]);
      expect(remove).to.eql([{ ts: [2000, 2000.4, 2000.8], name: 'device-family-remove-exclusion' }]);
    });

    it('keeps the AP isolation allow rules a reset deletes out of a device rules delete', () => {
      // an AP isolation reset deletes the ap_allow rules between devices in one request (s4/ap1); moving a device
      // into a group skips them (FWControlBase deleteHostAllPolicyAsync, skipSysAllowRule)
      const apAllow = (pid, target) => ({ pid, purpose: 'ap_allow', action: 'allow', type: 'mac', target, scope: ['AA:AA:AA:AA:AA:01'] });
      const reset = activities([
        row(1000.03, 'policy:delete', { policyID: '77' }, { id: 'b1', origin: apAllow('77', 'AA:AA:AA:AA:AA:02') }),
        row(1000.04, 'policy:delete', { policyID: '78' }, { id: 'b1', origin: apAllow('78', 'AA:AA:AA:AA:AA:03') }),
      ]);
      expect(_.map(reset, 'name')).to.not.include('device-rules-delete-all');
      // a device's own block and allow rules, deleted when it moves into a group, still are
      const own = (pid, target, action) => ({ pid, type: 'dns', action, target, scope: ['AA:AA:AA:AA:AA:01'] });
      const moved = activities([
        row(2000, 'policy:delete', { policyID: '90' }, { id: 'm1', origin: own('90', 'youtube.com', 'block') }),
        row(2000.2, 'policy:delete', { policyID: '91' }, { id: 'm1', origin: own('91', 'example.com', 'allow') }),
      ]);
      expect(moved).to.eql([{ ts: [2000, 2000.2], name: 'device-rules-delete-all' }]);
    });

    it('keeps Internet rules of groups (target TAG) out of a device rules delete on the MAC', () => {
      // a user's or network's Internet rule is a mac rule with the placeholder target TAG and the group in tag
      const tagRule = (pid, tag, action) => ({ pid, type: 'mac', target: 'TAG', action, tag: [tag], direction: 'bidirection' });
      for (const action of ['bypass', 'block']) {
        const acts = activities([
          row(1000, 'policy:delete', { policyID: '60' }, { id: 'c1', origin: tagRule('60', 'tag:5', action) }),
          row(1000.1, 'policy:delete', { policyID: '61' }, { id: 'c1', origin: tagRule('61', 'tag:9', action) }),
        ]);
        expect(_.map(acts, 'name'), action).to.not.include('device-rules-delete-all-mac');
        expect(_.map(acts, 'name'), action).to.not.include('device-rules-delete-all');
      }
      // two of a device's own rules on its MAC, deleted when it moves into a group, still are
      const mac = (pid, action) => ({ pid, type: 'mac', target: 'AA:AA:AA:AA:AA:01', action, direction: 'bidirection' });
      const moved = activities([
        row(2000, 'policy:delete', { policyID: '70' }, { id: 'm1', origin: mac('70', 'block') }),
        row(2000.1, 'policy:delete', { policyID: '71' }, { id: 'm1', origin: mac('71', 'allow') }),
      ]);
      expect(moved).to.eql([{ ts: [2000, 2000.1], name: 'device-rules-delete-all-mac' }]);
    });

    it('keeps the template rule deletes of one legacy app rule out of a device rules delete', () => {
      // a legacy app rule (box without TLX target lists) is one template rule per app domain, each carrying the
      // App's app_uid; pausing, resuming or editing it deletes them in one request (deleteAppPolicy) and creates
      // them again in the next (createAppPolicy). Non-app rules carry app_uid "" (FWPolicy setAppUidAndAppName)
      const uid = '4f1c2a9e-0b7d-4c55-9a51-3e2f00000001';
      const template = (pid, target) => ({ pid, type: 'dns', action: 'block', target, app_name: 'tiktok', app_uid: uid, scope: ['AA:AA:AA:AA:AA:01'] });
      const pause = activities([
        row(1000, 'policy:delete', { policyID: '40' }, { id: 'a1', origin: template('40', 'tiktok.com') }),
        row(1000.1, 'policy:delete', { policyID: '41' }, { id: 'a1', origin: template('41', 'tiktokv.com') }),
        row(1000.5, 'policy:create', _.omit(Object.assign(template('', 'tiktok.com'), { disabled: 1 }), 'pid'), { id: 'b1' }),
        row(1000.6, 'policy:create', _.omit(Object.assign(template('', 'tiktokv.com'), { disabled: 1 }), 'pid'), { id: 'b1' }),
      ]);
      expect(_.map(pause, 'name')).to.not.include('device-rules-delete-all');
      // a device moving into a group still deletes its app rule with its other rules as one action
      const own = (pid, target, extra = {}) => Object.assign({ pid, type: 'dns', action: 'block', target, app_uid: '', app_name: '', scope: ['AA:AA:AA:AA:AA:01'] }, extra);
      const moved = activities([
        row(2000, 'policy:delete', { policyID: '90' }, { id: 'm1', origin: own('90', 'youtube.com') }),
        row(2000.1, 'policy:delete', { policyID: '40' }, { id: 'm1', origin: template('40', 'tiktok.com') }),
        row(2000.2, 'policy:delete', { policyID: '41' }, { id: 'm1', origin: template('41', 'tiktokv.com') }),
        // a rule saved without app_uid (another client) still anchors
        row(2000.3, 'policy:delete', { policyID: '92' }, { id: 'm1', origin: _.omit(own('92', 'example.com', { action: 'allow' }), ['app_uid', 'app_name']) }),
      ]);
      expect(moved).to.eql([{ ts: [2000, 2000.1, 2000.2, 2000.3], name: 'device-rules-delete-all' }]);
    });

    it('names the delete and create again of a legacy app rule a pause, resume or edit, never a creation', () => {
      // a box without TLX target lists: FWBox+Comms pausePolicy and updateAppPolicy delete the app rule's template
      // rules in one request (deleteAppPolicy), then create them again with the same app_uid in the next
      // (createPolicy -> createAppPolicy), disabled 1 for a pause
      const uid = '4f1c2a9e-0b7d-4c55-9a51-3e2f00000002';
      const template = (pid, target, disabled) => ({ pid, type: 'dns', action: 'block', target, app_name: 'tiktok', app_uid: uid, scope: ['AA:AA:AA:AA:AA:01'], disabled });
      const redo = (from, to) => activities([
        row(1000, 'policy:delete', { policyID: '40' }, { id: 'a1', origin: template('40', 'tiktok.com', from) }),
        row(1000.1, 'policy:delete', { policyID: '41' }, { id: 'a1', origin: template('41', 'tiktokv.com', from) }),
        row(1001, 'policy:create', _.omit(template('', 'tiktok.com', to), 'pid'), { id: 'b1' }),
        row(1001.1, 'policy:create', _.omit(template('', 'tiktokv.com', to), 'pid'), { id: 'b1' }),
      ]);
      // a missing disabled is an active rule, as Policy.isDisabled() reads it (another client may leave it out)
      for (const [from, to, name] of [['0', 1, 'app-rule-pause-legacy'], ['1', 0, 'app-rule-resume-legacy'], ['0', 0, 'app-rule-edit-legacy'], ['1', 1, 'app-rule-edit-legacy'],
        [undefined, 1, 'app-rule-pause-legacy'], ['1', undefined, 'app-rule-resume-legacy'], [undefined, 0, 'app-rule-edit-legacy'], ['0', undefined, 'app-rule-edit-legacy'], ['1', 1, 'app-rule-edit-legacy']]) {
        const acts = redo(from, to);
        expect(_.map(acts, 'name'), `${from} -> ${to}`).to.not.include('app-rule-create-legacy-batch');
        expect(nameOf(acts, 1001), `${from} -> ${to}`).to.equal(name);
        expect(activityOf(acts, 1001), `${from} -> ${to}`).to.include.members([1000.1, 1001, 1001.1]);
      }
      // a new legacy app rule has an app_uid of its own: still a creation
      const fresh = activities([
        row(2000, 'policy:create', _.omit(template('', 'tiktok.com', 0), 'pid'), { id: 'c1' }),
        row(2000.1, 'policy:create', _.omit(template('', 'tiktokv.com', 0), 'pid'), { id: 'c1' }),
      ]);
      expect(fresh).to.eql([{ ts: [2000, 2000.1], name: 'app-rule-create-legacy-batch' }]);
      // deleting it right after it was made is no edit
      const undo = activities([
        row(3000, 'policy:create', _.omit(template('', 'tiktok.com', 0), 'pid'), { id: 'c2' }),
        row(3001, 'policy:delete', { policyID: '50' }, { id: 'd2', origin: template('50', 'tiktok.com', '0') }),
      ]);
      expect(_.map(undo, 'name')).to.not.include('app-rule-edit-legacy');
    });

    it('names only a Network Control write a network save', () => {
      const net = 'network:9f2c1a7e-1111-4c2b-9a51-000000000001';
      // DNS Booster and Ad Block Apply To with a network ticked
      for (const [key, value] of [['dnsmasq', { dnsCaching: true }], ['adblock', true]]) {
        const acts = activities([
          set(1000.01, 'policy', { [key]: value }, { id: 'b1', target: net, diff: [key] }),
          set(1000.02, 'policy', { [key]: value }, { id: 'b1', target: 'AA:AA:AA:AA:AA:01', diff: [key] }),
          set(1000.03, 'policy', { [key]: value }, { id: 'b1', target: 'tag:12', diff: [key] }),
        ]);
        expect(nameOf(acts, 1000.01), key).to.not.equal('network-save-batch');
      }
      // a network save that changes Network Control rows
      const save = activities([
        set(1000.01, 'policy', { hostTTL: 86400 }, { id: 's1', target: net, diff: ['hostTTL'] }),
        set(1000.02, 'policy', { monitor: false }, { id: 's1', target: net, diff: ['monitor'] }),
        row(1000.03, 'exception:create', { type: 'ALARM_NEW_DEVICE', 'p.intf.id': '9f2c1a7e-1111-4c2b-9a51-000000000001' }, { id: 's1' }),
      ]);
      expect(save).to.eql([{ ts: [1000.01, 1000.02, 1000.03], name: 'network-save-batch' }]);
    });

    it('names only a quarantine turn-on a New Device Quarantine enable', () => {
      // Apply To from all networks to some: the box flag goes off, two networks on. A network's Apply To commit
      // is its whole policy (FWControlNetwork commitData), so it carries acl, which Network Control never writes
      const network = { adblock: false, family: false, safeSearch: { state: false }, doh: { state: false }, monitor: true, acl: true,
        device_service_scan: false, newDeviceTag: { state: true, tag: 7 }, bypass_prevention: false };
      const applyTo = activities([
        set(1000, 'policy', { monitor: true, newDeviceTag: { state: false, tag: 7 }, ipAllocation: { dhcpIgnore: false } }, { id: 'B1', diff: ['newDeviceTag'] }),
        set(1000.2, 'policy', network, { id: 'B1', target: 'network:aaaa-1111', diff: ['newDeviceTag'] }),
        set(1000.3, 'policy', network, { id: 'B1', target: 'network:bbbb-2222', diff: ['newDeviceTag'] }),
      ]);
      expect(nameOf(applyTo, 1000)).to.not.equal('ndq-enable-batch');
      expect(nameOf(applyTo, 1000)).to.not.equal('network-save-batch');
      const enable = activities([
        row(2000, 'policy:create', { type: 'intranet', direction: 'bidirection', tag: ['tag:7'], action: 'block' }, { id: 'E1' }),
        row(2000.1, 'policy:create', { type: 'mac', target: 'TAG', direction: 'bidirection', tag: ['tag:7'], action: 'block' }, { id: 'E1' }),
        set(2000.2, 'policy', { newDeviceTag: { state: true, tag: '7' } }, { id: 'E1', diff: ['newDeviceTag'] }),
      ]);
      expect(enable).to.eql([{ ts: [2000, 2000.1, 2000.2], name: 'ndq-enable-batch' }]);
    });

    it('names only a family protect change Content Filtering', () => {
      // setup wizard on a box without directional Smart Queue
      const wizard = activities([
        set(1000.01, 'policy', { app: { bandwidth: { upload: 40, download: 300 } } }, { id: 'W', diff: ['app'] }),
        set(1000.02, 'dataPlan', { date: 1, total: 1000000000000 }, { id: 'W' }),
        row(1000.03, 'enableFeature', { featureName: 'data_plan' }, { id: 'W' }),
        row(1000.04, 'enableFeature', { featureName: 'cyber_security.autoBlock' }, { id: 'W' }),
        row(1000.05, 'policy:create', { target: 'default_c', type: 'category', expire: '', cronTime: '' }, { id: 'W' }),
        set(1000.06, 'policy', { dns_proxy: { default: ['x'] } }, { id: 'W', diff: ['dns_proxy'] }),
        row(1000.07, 'enableFeature', { featureName: 'adblock' }, { id: 'W' }),
        set(1000.08, 'policy', { adblock: true, adblock_ext: { fastmode: true, userconfig: { ads: 'on' } } }, { id: 'W', diff: ['adblock'] }),
      ]);
      expect(nameOf(wizard, 1000.01)).to.not.equal('content-filtering-set');
      // speed save on a box with legacy Smart Queue
      const speeds = activities([
        set(2000.01, 'policy', { app: { bandwidth: { upload: 40, download: 300 } } }, { id: 'Q', diff: ['app'] }),
        row(2000.02, 'policy:delete', { policyID: '12' }, { id: 'Q', origin: { pid: '12', type: 'mac', action: 'qos', priority: 4 } }),
        set(2000.03, 'policy', { qos: { state: true, qdisc: 'fq_codel', mode: 'static', upload: true, download: true } }, { id: 'Q' }),
      ]);
      expect(nameOf(speeds, 2000.01)).to.not.equal('content-filtering-set');
      // reset of native AP isolation
      const ap = activities([
        set(3000.01, 'policy', { isolation: { internal: false, external: false } }, { id: 'A', target: 'AA:AA:AA:AA:AA:01', diff: ['isolation'] }),
        set(3000.02, 'policy', { isolation: { internal: false, external: false } }, { id: 'A', target: 'tag:12', diff: ['isolation'] }),
        row(3000.03, 'policy:delete', { policyID: '77' }, { id: 'A', origin: { pid: '77', purpose: 'ap_allow', action: 'allow', type: 'mac', target: 'AA:AA:AA:AA:AA:02', scope: ['AA:AA:AA:AA:AA:01'] } }),
        row(3000.04, 'policy:delete', { policyID: '78' }, { id: 'A', origin: { pid: '78', purpose: 'ap_allow', action: 'allow', type: 'mac', target: 'AA:AA:AA:AA:AA:03', scope: ['AA:AA:AA:AA:AA:01'] } }),
        set(3000.05, 'policy', { app: { ap: { enable: false } } }, { id: 'A', diff: ['app'] }),
      ]);
      expect(nameOf(ap, 3000.05)).to.not.equal('content-filtering-set');
      // native mode, one category added: the family rules and the user's own rule for that category
      const cf = activities([
        set(4000.01, 'policy', { app: { family: { state: true, mode: 'native', setting: { porn: true, gamble: true } } } }, { id: 'F', diff: ['app'] }),
        row(4000.02, 'disableFeature', { featureName: 'family_protect' }, { id: 'F' }),
        row(4000.03, 'policy:delete', { policyID: '30' }, { id: 'F', origin: { pid: '30', type: 'category', action: 'block', target: 'porn', purpose: 'family' } }),
        row(4000.04, 'policy:delete', { policyID: '31' }, { id: 'F', origin: { pid: '31', type: 'category', action: 'block', target: 'gamble' } }),
        row(4000.05, 'policy:create', { type: 'category', action: 'block', direction: 'bidirection', target: 'porn', purpose: 'family', dnsmasq_only: true }, { id: 'F' }),
        row(4000.06, 'policy:create', { type: 'category', action: 'block', direction: 'bidirection', target: 'gamble', purpose: 'family', dnsmasq_only: true }, { id: 'F' }),
      ]);
      expect(cf).to.eql([{ ts: [4000.01, 4000.02, 4000.03, 4000.04, 4000.05, 4000.06], name: 'content-filtering-set' }]);
    });

    it('keeps a phone delete out of a web sign-out unless it follows the server stop', () => {
      const eid = { eid: 'eid-old-phone' };
      const cases = [
        [row(1000, 'enableWebToken', {}), row(1025, 'group:eid:delete', eid)], // remote support, then a phone delete
        [row(1000, 'group:eid:delete', eid), row(1040, 'enableWebToken', {}), row(1041, 'setAndStartGuardianService', { server: 'https://my.firewalla.com', region: 'us' })],
        [row(1000, 'group:eid:delete', eid), row(1030, 'enableWebToken', {})],
        [set(1000.001, 'guardian.business', { id: 'msp-1', name: 'Firewalla Support', alias: 'support' }, { id: 'b1' }),
          row(1000.002, 'setAndStartGuardianService', { id: 'msp-1', alias: 'support', server: 'https://support.firewalla.net' }, { id: 'b1' }),
          row(1000.003, 'enableWebToken', {}, { id: 'b1' }), row(1040, 'group:eid:delete', eid)],
      ];
      for (const rows of cases) {
        const acts = activities(rows);
        const del = rows.find(r => r.action.item === 'group:eid:delete').ts;
        expect(acts.map(a => a.name), JSON.stringify(rows.map(r => r.action.item))).to.not.include('revoke-web-access');
        expect(_.intersection(activityOf(acts, del), rows.filter(r => r.action.item === 'enableWebToken').map(r => r.ts))).to.eql([]);
      }
      // Settings -> sign out of web access: enableWebToken, the cloud remove, the server stop, the member delete
      const revoke = activities([row(2000, 'enableWebToken', {}), row(2001.5, 'stopGuardianSocketioServer', {}), row(2002, 'group:eid:delete', { eid: 'eid-web' })]);
      expect(revoke).to.eql([{ ts: [2001.5, 2002], name: 'revoke-web-access' }]);
    });

    it('keeps an Ad Block change out of a Bypass Prevention member add or remove', () => {
      const mac = 'AA:BB:CC:00:00:01';
      const device = (bypass, adblock) => ({ adblock, family: false, monitor: true, acl: true, safeSearch: { state: false }, doh: { state: false }, device_service_scan: false, bypass_prevention: bypass, tags: [] });
      const setting = { app: { bypass_prevention: { state: true, setting: { vpn: true, doh: true, apple_privacy_relay: true } } } };
      const add = activities([
        set(100, 'policy', device(false, true), { target: mac, diff: ['adblock'] }),
        set(107, 'policy', device(true, true), { target: mac, diff: ['bypass_prevention'] }),
        set(111, 'policy', setting, { id: 'r3', diff: [] }),
        row(111.2, 'policy:create', { type: 'category', action: 'block', direction: 'bidirection', target: 'vpn', purpose: 'family', dnsmasq_only: true, scope: [mac] }, { id: 'r3' }),
        row(111.4, 'policy:create', { type: 'category', action: 'block', direction: 'bidirection', target: 'doh', purpose: 'family', dnsmasq_only: true, scope: [mac] }, { id: 'r3' }),
        row(111.6, 'enableFeature', { featureName: 'bypass_prevention' }, { id: 'r3' }),
      ]);
      expect(activityOf(add, 111.2)).to.include(107).and.not.include(100);
      const remove = activities([
        set(700, 'policy', device(true, false), { target: mac, diff: ['adblock'] }),
        set(708, 'policy', device(false, false), { target: mac, diff: ['bypass_prevention'] }),
        set(712, 'policy', setting, { id: 'q3', diff: [] }),
        row(712.2, 'policy:delete', { policyID: '88' }, { id: 'q3', origin: { pid: '88', type: 'category', action: 'block', target: 'vpn', purpose: 'family', scope: [mac] } }),
        row(712.5, 'enableFeature', { featureName: 'bypass_prevention' }, { id: 'q3' }),
      ]);
      expect(activityOf(remove, 712.2)).to.include(708).and.not.include(700);
    });

    it('names only a strict list write an Active Protect strict turn-on', () => {
      const turnOn = (t0, list) => activities([
        row(t0, 'enableFeature', { featureName: 'cyber_security.autoBlock' }),
        row(t0 + 0.5, 'policy:create', { target: 'default_c', type: 'category', expire: '', cronTime: '' }),
        row(t0 + 1, 'enableFeature', { featureName: 'dns_proxy' }),
        set(t0 + 9, 'policy', { dns_proxy: { [list]: ['x'] } }, { diff: ['dns_proxy'] }),
      ]);
      expect(nameOf(turnOn(1000, 'default'), 1009)).to.not.equal('active-protect-strict');
      expect(nameOf(turnOn(2000, 'strict'), 2009)).to.equal('active-protect-strict');
    });

    it('names a Smart Queue pause or resume with a missing disabled, read as active like Policy.isDisabled()', () => {
      const half = (pid, disabled) => _.omitBy({ pid, type: 'mac', target: 'AA:AA:AA:AA:AA:01', action: 'qos', trafficDirection: 'download', rateLimit: '5Mbit', disabled }, _.isUndefined);
      const redo = (from, to) => activities([
        row(1000, 'policy:delete', { policyID: '80' }, { id: 'Q', origin: half('80', from) }),
        row(1000.1, 'policy:create', half('80', to), { id: 'Q' }),
      ]);
      // the App sends disabled 0 or 1 (FWPolicyMetaData toPayload); the box reads back "0" or "1"
      for (const [from, to, name] of [['0', 1, 'qos-rule-pause'], [undefined, 1, 'qos-rule-pause'], ['1', 0, 'qos-rule-resume'], ['1', undefined, 'qos-rule-resume'],
        ['0', 0, 'qos-rule-edit'], [undefined, 0, 'qos-rule-edit'], ['1', 1, 'qos-rule-edit'], [undefined, undefined, 'qos-rule-edit']]) {
        expect(redo(from, to), `${from} -> ${to}`).to.eql([{ ts: [1000, 1000.1], name }]);
      }
    });

    it('keeps a Smart Queue app rule pause out of the app rule created before it', () => {
      const half = (dir, more = {}) => Object.assign({ type: 'category', target: 'cc_12', app_name: 'qos_zoom', app_uid: 'zoom', action: 'qos', trafficDirection: dir, rateLimit: '5Mbit' }, more);
      const origin = pid => ({ origin: { pid, action: 'qos', disabled: 0, app_name: 'qos_zoom', type: 'category' } });
      const elements = (ts, id) => row(ts, 'updateIncludedElements', { category: 'cc_12', elements: ['zoom.us'] }, { id });
      const create = [
        row(1000, 'createOrUpdateCustomizedCategory', { obj: { type: 'net', name: 'qos_zoom_3f2a', app: 'qos_zoom' } }, { id: 'C0', action: { objectId: { category: 'cc_12' } } }),
        elements(1000.2, 'C1'),
        row(1000.3, 'policy:create', half('download'), { id: 'C1', action: { objectId: { pid: '80' } } }),
        elements(1000.4, 'C1'),
        row(1000.5, 'policy:create', half('upload'), { id: 'C1', action: { objectId: { pid: '81' } } }),
      ];
      const pause = [
        row(1030, 'policy:delete', { policyID: '81' }, Object.assign({ id: 'P' }, origin('81'))),
        elements(1030.1, 'P'),
        row(1030.2, 'policy:create', half('upload', { pid: '81', disabled: true }), { id: 'P' }),
        row(1030.3, 'policy:delete', { policyID: '80' }, Object.assign({ id: 'P' }, origin('80'))),
        elements(1030.4, 'P'),
        row(1030.5, 'policy:create', half('download', { pid: '80', disabled: true }), { id: 'P' }),
      ];
      const both = activities(create.concat(pause));
      expect(nameOf(both, 1000)).to.equal('app-rule-create-legacy-target-list');
      expect(activityOf(both, 1000)).to.not.include.members([1030, 1030.2, 1030.3, 1030.5]);
      expect(nameOf(both, 1030.2)).to.equal('qos-rule-pause');
      expect(nameOf(both, 1030.5)).to.equal('qos-rule-pause');
      // the pause alone, halves deleted first
      const alone = activities([
        row(1030, 'policy:delete', { policyID: '80' }, Object.assign({ id: 'P' }, origin('80'))),
        row(1030.1, 'policy:delete', { policyID: '81' }, Object.assign({ id: 'P' }, origin('81'))),
        elements(1030.2, 'P'),
        row(1030.3, 'policy:create', half('download', { pid: '80', disabled: true }), { id: 'P' }),
        elements(1030.4, 'P'),
        row(1030.5, 'policy:create', half('upload', { pid: '81', disabled: true }), { id: 'P' }),
      ]);
      expect(alone).to.eql([{ ts: [1030, 1030.3], name: 'qos-rule-pause' }, { ts: [1030.1, 1030.5], name: 'qos-rule-pause' }]);
    });

    it('joins only a pause sent right before a shortcut block to it', () => {
      const allow = (ts, disabled) => row(ts, 'policy:update', { pid: '41', type: 'category', target: 'games', action: 'allow', scope: ['AA:BB:CC:00:00:0A'], disabled, dnsmasq_only: true });
      const block = ts => row(ts, 'policy:create', { type: 'category', target: 'games', action: 'block', scope: ['AA:BB:CC:00:00:0B'], disabled: 0, dnsmasq_only: true });
      expect(activities([allow(300, 0), block(322)])).to.eql([]); // a resume, then a block for another device
      expect(activities([allow(400, 1), block(401.2)])).to.eql([{ ts: [400, 401.2], name: 'shortcut-block-pauses-allow-rules' }]);
    });

    it('joins only a rename right before a group create of the same name to it', () => {
      const cases = [
        [row(1000, 'tag:create', { name: 'Kids' }, { action: { objectId: { uid: '12' } } }),
          set(1030, 'tag', { name: 'Children' }, { target: '12', origin: { uid: '12', name: 'Kids', type: 'group' } })],
        [set(1000, 'tag', { name: 'Teens' }, { target: '7', origin: { uid: '7', name: 'Kids', type: 'group' } }),
          row(1040, 'tag:create', { name: 'Kids' }, { action: { objectId: { uid: '13' } } })],
        [row(1000, 'tag:create', { name: 'Alex', obj: { type: 'user' } }, { action: { objectId: { uid: '20', affiliatedUid: '21' } } }),
          set(1025, 'tag', { name: 'Alexander' }, { target: '20', origin: { uid: '20', name: 'Alex', type: 'user' } })],
      ];
      for (const rows of cases) expect(activities(rows)).to.eql([]);
      // a user's hidden group holds the name: it is renamed to a random UUID, then the group is created
      const clash = activities([
        set(2000, 'tag', { name: '5B0E1D2C-0000-4000-8000-000000000001' }, { target: '9', origin: { uid: '9', name: 'Kids', type: 'group' } }),
        row(2000.4, 'tag:create', { name: 'Kids' }, { action: { objectId: { uid: '14' } } }),
      ]);
      expect(clash).to.eql([{ ts: [2000, 2000.4], name: 'group-create-rename-clash' }]);
    });

    it('joins only a quarantine turn-off right before a group delete to it', () => {
      const off = ts => row(ts, 'disableFeature', { featureName: 'new_device_tag' });
      expect(activities([off(200), row(222, 'tag:remove', { name: 'Kids' })])).to.eql([]);
      expect(activities([off(300), row(300.4, 'tag:remove', { name: 'Quarantine' })])).to.eql([{ ts: [300, 300.4], name: 'delete-group-quarantine' }]);
    });

    it('keeps a WireGuard client add out of the legacy server turn-on', () => {
      const server = (ts) => set(ts, 'policy', { wireguard: { enabled: true, listenPort: 51820, subnet: '10.11.12.1/24' } }, { diff: ['wireguard'] });
      const peers = ts => row(ts, 'wireguard.setPeers', { peerConfig: [{ name: 'iPhone', publicKey: 'k', allowedIPs: ['10.11.12.2/32'] }] });
      const onThenAdd = activities([server(600), row(600.5, 'enableFeature', { featureName: 'wireguard' }), peers(618)]);
      expect(onThenAdd).to.eql([{ ts: [600, 600.5], name: 'legacy-wireguard-server' }]);
      // reset or subnet change: the server write, then the peers again
      expect(activities([server(700), peers(700.6)])).to.eql([{ ts: [700, 700.6], name: 'legacy-wireguard-server' }]);
    });

    // single values compare as strings: `ne: 0` lets false through, so a removal looked like a save
    it('keeps a port forward removal sent as false out of the save and edit rules', () => {
      const pf = (ts, fwd, id) => set(ts, 'policy', { portforward: fwd }, { id, diff: ['portforward'] });
      const fwd = (dport, extra = {}) => Object.assign({ dport, toPort: dport, protocol: 'tcp', toMac: 'AA:BB:CC:00:00:09' }, extra);
      // two removals in one batch: no forward saved, no edit
      const twoOff = activities([pf(1000, fwd('80', { state: false }), 'b1'), pf(1000.2, fwd('81', { state: false }), 'b1')]);
      expect(nameOf(twoOff, 1000)).to.not.equal('port-forward-edit');
      // a removal and a rule update in one batch: no create or edit
      const offUpdate = activities([pf(1100, fwd('82', { state: false }), 'b2'), row(1100.3, 'policy:update', { pid: '5', purpose: 'port_forwarding' }, { id: 'b2' })]);
      expect(nameOf(offUpdate, 1100)).to.not.equal('port-forward-save');
      // a forward to a new virtual IP, removed 20 s later: the removal is no part of the creation
      const vip = activities([
        row(1200, 'vipProfile:create', { ip: '192.168.1.50', name: 'nas' }, { action: { objectId: { uid: 'vip:7' } } }),
        pf(1202, fwd('83', { toIP: '192.168.1.50', toGuid: 'vip:7' }), 'b3'),
        pf(1222, fwd('83', { toIP: '192.168.1.50', toGuid: 'vip:7', state: false }), 'b4'),
      ]);
      expect(activityOf(vip, 1222)).to.not.include(1200);
      // an edit still is one: the old forward off and the new one saved in one batch
      const edit = activities([pf(1300, fwd('84', { state: false }), 'b5'), pf(1300.2, fwd('85', { state: true }), 'b5')]);
      expect(nameOf(edit, 1300)).to.equal('port-forward-edit');
      const fresh = activities([pf(1400, fwd('86'), 'b6'), row(1400.3, 'policy:create', { purpose: 'port_forwarding' }, { id: 'b6' })]);
      expect(nameOf(fresh, 1400)).to.equal('port-forward-save');
    });

    // extension/portforward/portforward.js removes a forward on `state == false`, which "" passes too
    it('keeps a port forward removal sent as "" out of the save, edit, new VIP and replace rules', () => {
      const pf = (ts, fwd, id) => set(ts, 'policy', { portforward: fwd }, { id, diff: ['portforward'] });
      const fwd = (dport, extra = {}) => Object.assign({ dport, toPort: dport, protocol: 'tcp', toMac: 'AA:BB:CC:00:00:09' }, extra);
      const names = acts => _.map(acts, 'name');
      expect(names(activities([pf(1000, fwd('80', { state: false }), 'b1'), pf(1000.2, fwd('81', { state: '' }), 'b1')]))).to.not.include('port-forward-edit');
      expect(names(activities([pf(1100, fwd('82', { state: '' }), 'b2'), row(1100.3, 'policy:update', { pid: '5', purpose: 'port_forwarding' }, { id: 'b2' })]))).to.not.include('port-forward-save');
      expect(names(activities([row(1200, 'vipProfile:create', { ip: '192.168.1.50', name: 'nas' }, { action: { objectId: { uid: 'vip:7' } } }),
        pf(1210, fwd('83', { toIP: '192.168.1.50', toGuid: 'vip:7', state: '' }), 'b3')]))).to.not.include('port-forward-save-new-vip');
      expect(names(activities([pf(1300, fwd('84', { state: false }), 'b4'), pf(1302, fwd('84', { state: '' }), 'b5')]))).to.not.include('port-forward-replace-overlapping');
    });

    it('keeps a disconnect sent as 0 out of a selected VPN profile update', () => {
      const commit = (ts, state) => set(ts, 'policy', { vpnClient: { state, type: 'openvpn', openvpn: { profileId: 'P' } } }, { diff: ['vpnClient'] });
      const save = ts => row(ts, 'saveOvpnProfile', { profileId: 'P', type: 'openvpn' });
      expect(nameOf(activities([save(1000), commit(1003, 0)]), 1003)).to.not.equal('vpn-profile-update-selected');
      expect(nameOf(activities([save(2000), commit(2003, false)]), 2003)).to.not.equal('vpn-profile-update-selected');
      expect(nameOf(activities([save(3000), commit(3003, true)]), 3003)).to.equal('vpn-profile-update-selected');
    });

    it('keeps a Quarantine group write turning DHCP ignore off as 0 out of the quarantine turn-on', () => {
      const create = row(1000, 'tag:create', { name: 'Quarantine', obj: { type: 'group' } }, { action: { objectId: { uid: '9' } } });
      const tagWrite = dhcpIgnore => set(1003, 'policy', { ipAllocation: { dhcpIgnore } }, { target: 'tag:9', diff: ['ipAllocation'] });
      expect(activityOf(activities([create, tagWrite(0)]), 1003)).to.eql([1003]);
      expect(nameOf(activities([_.cloneDeep(create), tagWrite(true)]), 1003)).to.equal('ndq-enable-create-group');
    });

    it('names only a reset of an unset DoH or SafeSearch a removed exclusion, not one stored as 1', () => {
      const reset = (ts, key, before, id) => set(ts, 'policy', { [key]: { state: false } }, { id, target: `AA:BB:CC:00:00:0${id.length}`, origin: { [key]: { state: before } }, diff: [key] });
      for (const [key, rule] of [['doh', 'device-doh-remove-exclusion'], ['safeSearch', 'device-safesearch-remove-exclusion']]) {
        const on = activities([reset(1000, key, 1, 'r1'), reset(1000.1, key, 1, 'r1')]);
        expect(nameOf(on, 1000), key).to.not.equal(rule);
        const excluded = activities([reset(2000, key, null, 'r2'), reset(2000.1, key, null, 'r2')]);
        expect(nameOf(excluded, 2000), key).to.equal(rule);
      }
      // adblock: top-level null and false are one value in the diff, so only a stored 1 or true can change
      const adblock = (ts, before) => set(ts, 'policy', { adblock: false }, { id: 'r3', origin: { adblock: before }, diff: ['adblock'] });
      expect(nameOf(activities([adblock(3000, 1), adblock(3000.1, 1)]), 3000)).to.not.equal('device-adblock-remove-exclusion');
    });

    it('joins a member commit to a Bypass Prevention add or remove only in that direction', () => {
      const mac = 'AA:BB:CC:00:00:05';
      const member = (ts, on) => set(ts, 'policy', { bypass_prevention: on }, { target: mac, diff: ['bypass_prevention'] });
      const create = ts => row(ts, 'policy:create', { purpose: 'family', target: 'vpn', type: 'category', action: 'block', scope: [mac] });
      const del = ts => row(ts, 'policy:delete', { policyID: '4' }, { origin: { pid: '4', purpose: 'family', target: 'vpn', type: 'category', action: 'block', scope: [mac] } });
      expect(activityOf(activities([member(1000, false), create(1004)]), 1000)).to.eql([1000]);
      expect(nameOf(activities([member(1100, true), create(1104)]), 1100)).to.equal('bypass-prevention-apply-to-add');
      expect(activityOf(activities([member(1200, true), del(1204)]), 1200)).to.eql([1200]);
      expect(nameOf(activities([member(1300, false), del(1304)]), 1300)).to.equal('bypass-prevention-apply-to-remove');
    });

    it('names only a block rule turned on a rule edited into the Ingress Firewall', () => {
      const edited = ts => row(ts, 'policy:delete', { policyID: '12' }, { origin: { pid: '12', type: 'ip', target: '203.0.113.9', direction: 'inbound', action: 'block' } });
      const pausedAllow = row(601, 'policy:create', { type: 'mac', target: 'TAG', direction: 'inbound', action: 'allow', disabled: 1 });
      expect(activities([edited(600), pausedAllow])).to.eql([]);
      const pausedBlock = row(701, 'policy:update', { pid: '3', type: 'mac', target: 'TAG', direction: 'inbound', action: 'block', disabled: 1 });
      expect(activities([edited(700), pausedBlock])).to.eql([]);
    });

    it('keeps an Emergency Access turn-off out of the turn-on before it', () => {
      const acl = (ts, on) => set(ts, 'policy', { acl: on, aclTimer: { state: true, time: 2000 } }, { diff: ['acl'] });
      const route = row(1002, 'policy:create', { type: 'mac', action: 'route', purpose: 'captivePortal', target: 'TAG' });
      const acts = activities([acl(1000, false), route, acl(1010, true)]);
      expect(nameOf(acts, 1000)).to.equal('emergency-access-on');
      expect(activityOf(acts, 1000)).to.not.include(1010);
    });

    it('keeps a device VPN turn-off out of the connect of its profile', () => {
      const multi = { vpnClient: { multiClients: [{ state: true, type: 'wireguard', wireguard: { profileId: 'wg_home' } }] } };
      const acts = activities([
        row(2000, 'startVpnClient', { profileId: 'wg_home', type: 'wireguard' }),
        set(2002, 'policy', multi, { origin: { vpnClient: { multiClients: [] } }, diff: ['vpnClient'] }),
        set(2010, 'policy', { vpnClient: { state: false, profileId: 'wg_home' } }, { target: 'AA:BB:CC:00:00:01', origin: { vpnClient: { state: true, profileId: 'wg_home' } }, diff: ['vpnClient'] }),
      ]);
      expect(activityOf(acts, 2002)).to.not.include(2010);
    });

    it('does not name ordinary deletes of one domain on two devices a Device Active Protect delete', () => {
      const del = (ts, pid, mac, action) => row(ts, 'policy:delete', { policyID: pid }, { origin: { pid, type: 'dns', target: 'example.com', action, scope: [mac] } });
      const acts = activities([del(1000, '1', 'AA:BB:CC:00:00:01', 'block'), del(1002, '2', 'AA:BB:CC:00:00:02', 'allow')]);
      expect(nameOf(acts, 1000)).to.not.equal('dap-target-rule-delete-multiple');
    });

    it('names no VPN profile update after a failed delete of that profile', () => {
      const acts = activities([
        row(1000, 'deleteOvpnProfile', { profileId: 'home' }, { success: false }),
        row(1005, 'saveOvpnProfile', { profileId: 'home', type: 'openvpn' }),
      ]);
      expect(nameOf(acts, 1005)).to.not.equal('vpn-client-profile-update');
    });

    it('names a Region Blocking sync after another app setting no TLD switch', () => {
      const tld = (ts, target) => row(ts, 'policy:create', { type: 'dns', target, action: 'block', purpose: 'region_blocking', dnsmasq_only: true }, { id: `T${Math.floor(ts)}` });
      const app = ts => set(ts, 'policy', { app: { askai: { enable: true }, region_blocking_tld: { state: true } } }, { diff: ['app'] });
      expect(nameOf(activities([app(1000), tld(1030, 'ru'), tld(1030.1, 'by')]), 1000)).to.not.equal('region-tld-switch');
      expect(nameOf(activities([app(2000), tld(2000.6, 'ru'), tld(2000.7, 'by')]), 2000)).to.equal('region-tld-switch');
    });

    it('keeps an Ingress Firewall turned off and on again out of a rule edit into it', () => {
      const firewall = ts => row(ts, 'policy:create', { type: 'mac', target: 'TAG', direction: 'inbound' });
      const off = row(400, 'policy:delete', { policyID: '7' }, { origin: { pid: '7', type: 'mac', target: 'TAG', direction: 'inbound', action: 'block' } });
      expect(activities([off, firewall(404)])).to.eql([]);
      // a rule edited into the all devices inbound block while the firewall is paused
      const edited = row(500, 'policy:delete', { policyID: '12' }, { origin: { pid: '12', type: 'ip', target: '203.0.113.9', direction: 'inbound', action: 'block' } });
      const resume = row(502.2, 'policy:update', { pid: '3', type: 'mac', target: 'TAG', direction: 'inbound', action: 'block', disabled: 0 });
      expect(activities([edited, resume])).to.eql([{ ts: [500, 502.2], name: 'rule-to-ingress-firewall' }]);
    });
  });

  describe('custom rules', () => {
    const linkRule = { id: 'link', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], link: [{ anchor: 'action.value.k', follower: 'target:after(x:)' }], windowSec: 10 };

    it('replaces the shipped rules with config actionGroupRules, and skips a rule it cannot read', () => {
      withRules([linkRule, { id: 'bad', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { near: 1 } } }], sameId: true, windowSec: 10 },
        { id: 'loose', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], windowSec: 10 }]);
      expect(new ActionGrouper().config().rules.map(r => r.id)).to.eql(['link']);
      // a version it does not know falls back to the shipped file
      rules = { version: 2, rules: [linkRule] };
      expect(new ActionGrouper().config().rules.length).to.equal(shipped.rules.length);
    });

    it('skips a rule whose link is no list of anchor and follower paths', () => {
      const adj = { anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], adjacent: true, windowSec: 10 };
      withRules([false, 0, '', { anchor: 'action.value.k', follower: 'action.value.k' }, [null], ['k']].map((link, i) => Object.assign({ id: `bad${i}`, link }, adj))
        .concat([Object.assign({ id: 'ok', link: [] }, adj)]));
      expect(new ActionGrouper().config().rules.map(r => r.id)).to.eql(['ok']);
    });

    it('skips a rule with a matcher at its top level, where it would constrain nothing', () => {
      withRules(['target', 'action', 'value', 'diffHas'].map(k => Object.assign({ id: `top-${k}`, [k]: k === 'diffHas' ? 'k' : k === 'action' ? { item: 'a' } : k === 'target' ? { eq: 'tag:1' } : { 'action.value.k': { eq: 1 } } },
        { anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], sameId: true, windowSec: 10 })).concat([linkRule]));
      expect(new ActionGrouper().config().rules.map(r => r.id)).to.eql(['link']);
    });

    it('skips a matcher with an empty item or mtype, which would match every row', () => {
      const base = { followers: [{ action: { item: 'f' } }], sameId: true, windowSec: 10 };
      withRules([{ item: '' }, { item: [] }, { item: ['a', ''] }, { mtype: '' }, { item: 'a', mtype: 'cmd' }]
        .map((action, i) => Object.assign({ id: `r${i}`, anchor: { action } }, base)),
      { automatic: [{ action: { item: '' } }, { action: { mtype: '' } }], partOnly: [{ action: { item: [''] } }] });
      const g = new ActionGrouper();
      expect(g.config().rules.map(r => r.id)).to.eql(['r4']);
      const update = row(100, 'policy:update', { policyID: '1' });
      g.group(update);
      expect(update.action).to.not.have.property('automatic');
      expect(update.action).to.not.have.property('partOnly');
    });

    it('skips a rule with sameID', () => {
      const base = { anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], link: linkRule.link, windowSec: 10 };
      // label, source and notes describe a rule in the full rules file
      withRules([Object.assign({ id: 'typo', sameID: true }, base), Object.assign({ id: 'ok', label: 'l', source: 's', notes: 'n' }, base)]);
      expect(new ActionGrouper().config().rules.map(r => r.id)).to.eql(['ok']);
    });

    it('skips an automatic entry with action {}', () => {
      const empty = [{}, { action: {} }, { target: {} }, { value: {} }, { action: { item: 'a' }, target: {} }];
      withRules(empty.map((m, i) => ({ id: `r${i}`, anchor: { action: { item: 'a' } }, followers: [m], sameId: true, windowSec: 10 }))
        .concat(empty.map((m, i) => ({ id: `a${i}`, anchor: m, followers: [{ action: { item: 'f' } }], sameId: true, windowSec: 10 }))),
      { automatic: empty, partOnly: empty });
      const g = new ActionGrouper();
      expect(g.config().rules).to.eql([]);
      expect(g.config().automatic).to.eql([]);
      expect(g.config().partOnly).to.eql([]);
      const r = row(100, 'a', {});
      g.group(r);
      expect(r.action).to.not.have.property('automatic');
      expect(r.action).to.not.have.property('partOnly');
    });

    it('skips a value condition {}', () => {
      const m = { action: { item: 'a' }, value: { 'action.value.k': {} } };
      const rule = (id, value) => ({ id, anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value }], sameId: true, windowSec: 10 });
      // an empty object as an operator's argument is a value to compare with, not an empty condition
      withRules([rule('empty', m.value), rule('eq', { 'action.value.k': { eq: {} } })], { automatic: [m], partOnly: [m] });
      const conf = new ActionGrouper().config();
      expect(conf.rules.map(r => r.id)).to.eql(['eq']);
      expect(conf.automatic).to.eql([]);
      expect(conf.partOnly).to.eql([]);
    });

    it('skips an empty prefix or contains, which would match almost everything', () => {
      const empty = [{ target: { prefix: '' } }, { value: { 'action.value.k': { prefix: '' } } }, { value: { 'action.value.k': { contains: '' } } }];
      const rule = (id, m) => ({ id, anchor: { action: { item: 'a' } }, followers: [Object.assign({ action: { item: 'f' } }, m)], sameId: true, windowSec: 10 });
      // eq and ne compare with "" as a value
      withRules(empty.map((m, i) => rule(`r${i}`, m)).concat([rule('ok', { target: { eq: '' }, value: { 'action.value.k': { ne: '' }, 'action.value.j': { eq: '' } } })]),
        { automatic: empty, partOnly: empty });
      const conf = new ActionGrouper().config();
      expect(conf.rules.map(r => r.id)).to.eql(['ok']);
      expect(conf.automatic).to.eql([]);
      expect(conf.partOnly).to.eql([]);
    });

    it('keeps the first of two rules with one id, as the rules check rejects the second', () => {
      const other = { id: 'link', anchor: { action: { item: 'b' } }, followers: [{ action: { item: 'f' } }], sameId: true, windowSec: 10 };
      withRules([linkRule, other]);
      const conf = new ActionGrouper().config();
      expect(conf.rules.length).to.equal(1);
      expect(conf.rules[0].link.length).to.equal(1);
    });

    it('links on a common value within the window only', () => {
      withRules([linkRule]);
      const g = new ActionGrouper();
      const a = row(100, 'a', { k: 7 });
      const f1 = row(105, 'f', {}, { target: 'x:7' });
      const f2 = row(111, 'f', {}, { target: 'x:7' });
      [a, f1, f2].forEach(r => g.group(r));
      expect(f1.action.group).to.eql({ anchor: 100, rule: 'link' });
      expect(f2.action).to.not.have.property('group'); // 11 s after the anchor
    });

    it('links a value only when the row named by anchorLacks or followerLacks does not hold it there', () => {
      // a profile removed from a list: in the follower's origin list, not in its new one
      withRules([{ id: 'removed', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }],
        link: [{ anchor: 'action.value.k', follower: 'origin.list[]', followerLacks: 'action.value.list[]' }], windowSec: 10 },
      { id: 'added', anchor: { action: { item: 'b' } }, followers: [{ action: { item: 'g' } }],
        link: [{ anchor: 'action.value.list[]', follower: 'action.value.k', anchorLacks: 'origin.list[]' }], windowSec: 10 }]);
      const g = new ActionGrouper();
      const a = row(100, 'a', { k: 7 });
      const kept = row(101, 'f', { list: [7, 8] }, { origin: { list: [7, 8] } });
      const removed = row(102, 'f', { list: [8] }, { origin: { list: [7, 8] } });
      const b = row(200, 'b', { list: [8, 9] }, { origin: { list: [8] } });
      const old = row(201, 'g', { k: 8 });
      const added = row(202, 'g', { k: 9 });
      [a, kept, removed, b, old, added].forEach(r => g.group(r));
      expect(kept.action).to.not.have.property('group');
      expect(removed.action.group).to.eql({ anchor: 100, rule: 'removed' });
      expect(old.action).to.not.have.property('group');
      expect(added.action.group).to.eql({ anchor: 200, rule: 'added' });
    });

    it('skips a rule whose link pair has a key it does not know or a bad lacks path', () => {
      const base = { anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], windowSec: 10 };
      withRules([{ followerLack: 'action.value.k' }, { anchorLacks: '' }, { followerLacks: 'a(b)' }, { anchorLacks: 1 }, {}]
        .map((more, i) => Object.assign({ id: `l${i}`, link: [Object.assign({ anchor: 'action.value.k', follower: 'action.value.k' }, more)] }, base)));
      expect(new ActionGrouper().config().rules.map(r => r.id)).to.eql(['l4']);
    });

    it('joins an adjacent follower only right after the group', () => {
      withRules([{ id: 'adj', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], adjacent: true, windowSec: 60 }]);
      const g = new ActionGrouper();
      const rows = [row(100, 'a'), row(101, 'f'), row(102, 'f'), row(103, 'x'), row(104, 'f')];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'adj' });
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'adj' });
      expect(rows[4].action).to.not.have.property('group'); // another row came in between
    });

    it('lists the rows a before rule lets come first on the anchor', () => {
      withRules([{ id: 'pre', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], sameId: true, before: true, windowSec: 60 }]);
      const g = new ActionGrouper();
      const f = row(100, 'f'); const a = row(101, 'a'); a.id = f.id;
      [f, a].forEach(r => g.group(r));
      expect(a.action.group).to.eql({ followers: [{ ts: 100, rule: 'pre' }] });
    });

    it('joins a distinctId follower only from another request, either way', () => {
      withRules([{ id: 'apart', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], link: [{ anchor: 'action.value.k', follower: 'action.value.k' }], distinctId: true, before: true, windowSec: 10 }]);
      const g = new ActionGrouper();
      const rows = [row(100, 'a', { k: 1 }, { id: 'r1' }), row(101, 'f', { k: 1 }, { id: 'r1' }), row(102, 'f', { k: 1 }, { id: 'r2' }),
        row(200, 'f', { k: 2 }, { id: 'r3' }), row(201, 'a', { k: 2 }, { id: 'r3' }), row(300, 'f', { k: 3 }, { id: 'r4' }), row(301, 'a', { k: 3 }, { id: 'r5' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group'); // the anchor's own request
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'apart' });
      expect(rows[4].action).to.not.have.property('group');
      expect(rows[6].action.group).to.eql({ followers: [{ ts: 300, rule: 'apart' }] });
    });

    it('skips a rule whose flag, window or id has the wrong type, and still runs the valid rule after it', () => {
      const base = { anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], link: [{ anchor: 'action.value.k', follower: 'action.value.k' }], windowSec: 10 };
      const bad = [{ adjacent: 'false' }, { sameId: 1 }, { distinctId: 'true' }, { before: 'false' }, { adjacent: null },
        { windowSec: true }, { windowSec: [10] }, { windowSec: 'Infinity' }, { windowSec: '10' }, { windowSec: Infinity }, { id: 5 }, { id: ['x'] }];
      withRules(bad.map((b, i) => Object.assign({ id: `bad${i}` }, base, b)).concat([Object.assign({ id: 'good' }, base)]));
      const g = new ActionGrouper();
      expect(g.config().rules.map(r => r.id)).to.eql(['good']);
      const rows = [row(100, 'a', { k: 1 }), row(101, 'x'), row(102, 'f', { k: 1 })];
      rows.forEach(r => g.group(r));
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'good' });
    });

    it('skips a rule that asks for both sameId and distinctId', () => {
      withRules([{ id: 'both', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], sameId: true, distinctId: true, windowSec: 10 }]);
      expect(new ActionGrouper().config().rules).to.eql([]);
    });

    it('takes the first rule in file order, as a follower or as an anchor', () => {
      withRules([{ id: 'first', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], adjacent: true, windowSec: 60 },
        { id: 'second', anchor: { action: { item: 'f' } }, followers: [{ action: { item: 'a' } }], sameId: true, before: true, windowSec: 60 }]);
      const g = new ActionGrouper();
      const rows = [row(100, 'a'), row(101, 'x'), row(102, 'a'), row(103, 'f')];
      rows[3].id = rows[0].id;
      rows.forEach(r => g.group(r));
      expect(rows[3].action.group).to.eql({ anchor: 102, rule: 'first' }); // not also the before link to 100
    });

    it('treats rows a before rule linked as one group for a later adjacent row', () => {
      withRules([{ id: 'pre', anchor: { action: { item: 'b' } }, followers: [{ action: { item: 'a' } }], adjacent: true, before: true, windowSec: 60 },
        { id: 'adj', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], adjacent: true, windowSec: 60 }]);
      const g = new ActionGrouper();
      const rows = [row(100, 'a'), row(101, 'b'), row(102, 'f')];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ followers: [{ ts: 100, rule: 'pre' }] });
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'adj' }); // b, right before, is in a's group
    });

    it('never links to a row with a later ts', () => {
      withRules([linkRule]);
      const g = new ActionGrouper();
      const a = row(200, 'a', { k: 7 });
      const f = row(150, 'f', {}, { target: 'x:7' }); // the clock stepped back
      [a, f].forEach(r => g.group(r));
      expect(f.action).to.not.have.property('group');
    });

    it('skips a rule with an operator the engine does not define', () => {
      withRules([{ id: 'proto', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { toString: 1 } } }], sameId: true, windowSec: 10 }]);
      expect(new ActionGrouper().config().rules).to.eql([]);
    });

    it('skips a matcher of the wrong shape, and still runs the valid rules after it', () => {
      const f = { action: { item: 'f' } };
      const bad = [
        { action: false }, { action: { item: 5 } }, { action: { item: ['f', 5] } }, { action: { mtype: ['cmd'] } },
        { target: 'x' }, { target: { eq: 5 } }, { target: { prefix: { toString: false } } },
        { value: true }, { value: { 'action.value.k': true } }, { value: { 'action.value.k': { prefix: { toString: false } } } },
        { value: { 'action.value.k': { in: 1 } } }, { value: { 'action.value.k': { in: [{}] } } }, { value: { 'action.value.k': { exists: 'yes' } } },
        { value: { 'action.value.k': { contains: {} } } }, { value: { 'action.value.k': { eq: undefined } } },
        { diffHas: 5 }, { diffHas: [] }, { diffHas: ['tags', 1] },
      ];
      withRules(bad.map((m, i) => ({ id: `bad${i}`, anchor: { action: { item: 'a' } }, followers: [Object.assign({}, f, m)], sameId: true, windowSec: 10 }))
        .concat([{ id: 'good', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { prefix: 'x' } } }], sameId: true, windowSec: 10 }]),
      { partOnly: [{ action: false }, { value: { 'action.value.k': false } }], automatic: [{ target: { prefix: 1 } }] });
      const g = new ActionGrouper();
      expect(g.config().rules.map(r => r.id)).to.eql(['good']);
      expect(g.config().partOnly).to.eql([]);
      expect(g.config().automatic).to.eql([]);
      const rows = [row(100, 'a', {}, { id: 's' }), row(101, 'f', { k: 'xy' }, { id: 's' }), row(102, 'policy:create', {})];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'good' });
      expect(rows[2].action).to.not.have.property('partOnly');
    });

    it('matches empty on a missing or empty string value, and on nothing else', () => {
      withRules([{ id: 'e', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { empty: true } } }], sameId: true, windowSec: 10 },
        { id: 'n', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { empty: false } } }], sameId: true, windowSec: 10 },
        { id: 'bad', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' }, value: { 'action.value.k': { empty: 'yes' } } }], sameId: true, windowSec: 10 }]);
      const g = new ActionGrouper();
      expect(g.config().rules.map(r => r.id)).to.eql(['e', 'n']);
      const rules = [{}, { k: '' }, { k: 'x' }, { k: 0 }, { k: false }].map((value, i) => {
        const ts = 100 + i * 10;
        const rows = [row(ts, 'a', {}, { id: `s${i}` }), row(ts + 1, 'f', value, { id: `s${i}` })];
        rows.forEach(r => g.group(r));
        return rows[1].action.group.rule;
      });
      expect(rules).to.eql(['e', 'e', 'n', 'n', 'n']);
    });

    it('marks automatic rows and keeps them out of groups', () => {
      withRules([{ id: 'adj', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], adjacent: true, windowSec: 60 }],
        { automatic: [{ action: { item: 'auto' } }] });
      const g = new ActionGrouper();
      const rows = [row(100, 'a'), row(101, 'auto'), row(102, 'f')];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.automatic).to.equal(true);
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'adj' }); // an automatic row does not break adjacency
    });
  });

  describe('activities', () => {
    beforeEach(() => withRules([], { activity: { idleSec: 60, maxSec: { default: 600 } } }));

    it('reads back at least as far as the windows the grouper uses, whatever the table holds', () => {
      withRules([], { activity: { idleSec: 60, maxSec: { default: 0, apAdopt: 'abc', import: 1800 } } });
      expect(new ActionGrouper().lookbackSec()).to.equal(1800);
      withRules([], { activity: { idleSec: 60, maxSec: { default: 0 } } });
      expect(new ActionGrouper().lookbackSec()).to.equal(1200); // what maxSec() falls back to
      withRules([], { activity: { idleSec: 60, maxSec: 'x' } });
      expect(new ActionGrouper().lookbackSec()).to.equal(1200);
    });

    it('folds the rows between begin and end under begin', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'x1', kind: 'import' }), row(110, 'policy:create', {}),
        row(120, 'activity:end', { activityId: 'x1', result: 'ok' }), row(130, 'policy:create', {})];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'activity:import' });
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'activity:import' });
      expect(rows[3].action).to.not.have.property('group');
    });

    it('closes an activity left open after idleSec, a late end still finds it', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'x2', kind: 'import' }), row(200, 'policy:create', {}),
        row(300, 'activity:end', { activityId: 'x2', result: 'interrupted' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'activity:import' });
    });

    it('ends one at the next begin, ignores an end without begin', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'x3', kind: 'a' }), row(101, 'activity:begin', { activityId: 'x4', kind: 'b' }),
        row(102, 'policy:create', {}), row(103, 'activity:end', { activityId: 'nope' }), row(104, 'policy:create', {})];
      rows.forEach(r => g.group(r));
      expect(rows[2].action.group).to.eql({ anchor: 101, rule: 'activity:b' });
      expect(rows[3].action).to.not.have.property('group'); // no part of x4
      expect(rows[4].action.group).to.eql({ anchor: 101, rule: 'activity:b' });
    });

    it('does not let a later tap join a row of an ended activity', () => {
      rules = Object.assign({}, rules, { rules: [{ id: 'link', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], link: [{ anchor: 'action.value.k', follower: 'action.value.k' }], windowSec: 60 }] });
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'x6', kind: 'import' }), row(101, 'a', { k: 1 }),
        row(102, 'activity:end', { activityId: 'x6' }), row(103, 'f', { k: 1 })];
      rows.forEach(r => g.group(r));
      expect(rows[3].action).to.not.have.property('group');
    });

    it('rebuilds an open activity from saved rows', () => {
      const g = new ActionGrouper();
      g.load([row(100, 'activity:begin', { activityId: 'x5', kind: 'import' })]);
      const r = row(110, 'policy:create', {});
      g.group(r);
      expect(r.action.group).to.eql({ anchor: 100, rule: 'activity:import' });
    });
  });

  it('joins a device set to a new user\'s affiliated group', () => {
    const g = new ActionGrouper();
    const create = row(100, 'tag:create', { name: 'Ann', obj: { type: 'user' }, affiliated: { name: 'Ann devices' } }, { action: { objectId: { uid: '8', affiliatedUid: '9' } } });
    const add = row(103, 'policy', { tags: [9] }, { target: 'AA:BB:CC:DD:EE:01', action: { mtype: 'set' }, diff: ['tags'] });
    [create, add].forEach(r => g.group(r));
    expect(add.action.group).to.eql({ anchor: 100, rule: 'create-user-with-devices' });
  });

  it('marks a scheduled sampleOnce automatic and groups manual latency target checks', () => {
    const g = new ActionGrouper();
    const auto = row(100, 'sampleOnce', {});
    const checks = [row(110, 'sampleOnce', { save_result: false, target: '1.1.1.1' }), row(111, 'sampleOnce', { save_result: false, target: '8.8.8.8' })];
    checks.forEach(c => { c.id = 'tap-1' });
    [auto, ...checks].forEach(r => g.group(r));
    expect(auto.action.automatic).to.equal(true);
    expect(checks[0].action).to.not.have.property('automatic');
    expect(checks[1].action.group).to.include({ anchor: 110, rule: 'network-monitor-target-check' });
  });

  it('anchors a box policy set on what its diff changed', () => {
    const g = new ActionGrouper();
    const set = row(100, 'policy', { tags: ['9'] }, { target: 'AA:BB:CC:DD:EE:02', action: { mtype: 'set' }, diff: [] });
    expect(g.config().rules.find(r => r.id === 'device-group-membership-batch')).to.exist;
    g.group(set);
    expect(set.action).to.not.have.property('group');
  });

  describe('partOnly', () => {
    it('marks a lone enableWebToken partOnly, the request remote support sends alone', () => {
      const g = new ActionGrouper();
      const token = row(100, 'enableWebToken', {});
      g.group(token);
      expect(token.action.partOnly).to.equal(true);
      expect(token.action).to.not.have.property('group');
    });

    it('still groups a partOnly row a rule links, and marks only the listed requests', () => {
      const g = new ActionGrouper();
      // web sign-in: enableWebToken, then setAndStartGuardianService
      const token = row(100, 'enableWebToken', {});
      const start = row(101, 'setAndStartGuardianService', { server: 'https://my.firewalla.com', region: 'us' });
      [token, start].forEach(r => g.group(r));
      expect(token.action.partOnly).to.equal(true);
      expect(start.action).to.not.have.property('partOnly');
      expect(start.action.group).to.eql({ followers: [{ ts: 100, rule: 'guardian-web-or-msp-connect' }] });
      // Settings -> sign out of web access: the server stop joins the member delete
      const stop = row(200, 'stopGuardianSocketioServer', {});
      const del = row(200.5, 'group:eid:delete', { eid: 'eid-web' });
      [stop, del].forEach(r => g.group(r));
      expect(stop.action.partOnly).to.equal(true);
      expect(del.action).to.not.have.property('partOnly');
      expect(del.action.group).to.eql({ followers: [{ ts: 200, rule: 'revoke-web-access' }] });
    });

    it('lets a partOnly row anchor a group, and leaves rows of an activity or a named op unmarked', () => {
      withRules([{ id: 'r', anchor: { action: { item: 'step' } }, followers: [{ action: { item: 'f' } }], sameId: true, windowSec: 10 }],
        { partOnly: [{ action: { item: 'step' } }], activity: { idleSec: 60, maxSec: { default: 600 } } });
      const g = new ActionGrouper();
      const step = row(100, 'step', {}, { id: 'b' });
      const f = row(101, 'f', {}, { id: 'b' });
      [step, f].forEach(r => g.group(r));
      expect(step.action.partOnly).to.equal(true);
      expect(f.action.group).to.eql({ anchor: 100, rule: 'r' });
      const inOp = row(200, 'step', {}, { action: { op: { id: 'o1', name: 'web-sign-in' } } });
      const begin = row(300, 'activity:begin', { activityId: 'a1', kind: 'import' });
      const inActivity = row(301, 'step', {});
      [inOp, begin, inActivity].forEach(r => g.group(r));
      expect(inOp.action).to.not.have.property('partOnly');
      expect(inActivity.action).to.not.have.property('partOnly');
    });

    it('marks the first VPN client init box save partOnly, a box save that changes more keys not', () => {
      const g = new ActionGrouper();
      // FWVPNClientViewController / FWVPNClientHelper: vpnClientInited = true, then the whole box policy commit
      // (FWBox commitData), whose diff holds only the key it changed
      const box = { monitor: 1, adblock: 0, vpnClientInited: 1, family: 0, vpn: { state: 0 }, vulScan: 0 };
      const init = row(100, 'policy', box, { action: { mtype: 'set' }, diff: ['vpnClientInited'] });
      g.group(init);
      expect(init.action.partOnly).to.equal(true);
      // every App box save carries vpnClientInited: one that also changes Ad Block is the user's own action
      const save = row(200, 'policy', Object.assign({}, box, { adblock: 1 }), { action: { mtype: 'set' }, diff: ['adblock', 'vpnClientInited'] });
      g.group(save);
      expect(save.action).to.not.have.property('partOnly');
      // a device save carrying the same key is no box init
      const device = row(300, 'policy', { vpnClientInited: 1 }, { target: 'AA:BB:CC:DD:EE:01', action: { mtype: 'set' }, diff: ['vpnClientInited'] });
      g.group(device);
      expect(device.action).to.not.have.property('partOnly');
      // Tweaks -> Reset VPN Init (FWTweaksViewController) sets it back to false: a tap of its own
      const reset = row(400, 'policy', Object.assign({}, box, { vpnClientInited: false }), { action: { mtype: 'set' }, diff: ['vpnClientInited'] });
      g.group(reset);
      expect(reset.action).to.not.have.property('partOnly');
    });

    it('drops a saved partOnly when it replays a row', () => {
      withRules([], { partOnly: [{ action: { item: 'step' } }] });
      const g = new ActionGrouper();
      g.load([row(100, 'other', {}, { action: { partOnly: true } })]);
      expect(g.phones.get('phone-a').rows[0].row.action).to.not.have.property('partOnly');
    });
  });

  describe('op from the App', () => {
    const LINK = [{ id: 'pf', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }],
      link: [{ anchor: 'action.value.k', follower: 'action.value.k' }], windowSec: 60 }];
    const opRow = (ts, item, op, value = {}) => row(ts, item, value, { action: { op } });
    beforeEach(() => withRules(LINK, { activity: { idleSec: 60, maxSec: { default: 600, apAdopt: 2400 }, idleSecByKind: { apAdopt: 2400 } } }));

    it('same op joins with the first row self-anchored', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'policy:create', { id: 'o1', name: 'qos-rule-edit' }), opRow(101, 'policy:update', { id: 'o1', name: 'qos-rule-edit' })];
      rows.forEach(r => g.group(r));
      expect(rows[0].action.group).to.eql({ anchor: 100, rule: 'qos-rule-edit' });
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'qos-rule-edit' });
    });

    it('a single-row op is named', () => {
      const g = new ActionGrouper();
      const r = opRow(100, 'policy:create', { id: 'o2', name: 'dmz-save' });
      g.group(r);
      expect(r.action.group).to.eql({ anchor: 100, rule: 'dmz-save' });
    });

    // the App tags every write it has no name for with an unnamed op, so those rows group as if untagged
    it('unnamed op rows go through the rules, with rows without an op and with each other', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'a', { k: 1 }), opRow(101, 'f', { id: 'o3' }, { k: 1 }),
        opRow(200, 'a', { id: 'u1' }, { k: 2 }), opRow(201, 'f', { id: 'u2' }, { k: 2 })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'pf' });
      expect(rows[3].action.group).to.eql({ anchor: 200, rule: 'pf' });
    });

    it('an unnamed op row as an anchor collects rule followers that came before it', () => {
      withRules([{ id: 'pre', anchor: { action: { item: 'a' } }, followers: [{ action: { item: 'f' } }], sameId: true, before: true, windowSec: 60 }]);
      const g = new ActionGrouper();
      const rows = [opRow(100, 'f', { id: 'u3' }), opRow(101, 'a', { id: 'u4' })];
      rows.forEach(r => { r.id = 'same'; g.group(r) });
      expect(rows[1].action.group).to.eql({ followers: [{ ts: 100, rule: 'pre' }] });
    });

    // load() reads a capped window: an activity's begin or an op's first row can fall outside it
    it('a replayed activity member whose begin was cut stays out of the rules', () => {
      const g = new ActionGrouper();
      const member = opRow(1050, 'a', { id: 'u7' }, { k: 1 });
      member.action.group = { anchor: 500, rule: 'activity:apAdopt' };
      const end = opRow(1051, 'activity:end', { id: 'u8' }, { activityId: 'act-1' });
      end.action.group = { anchor: 500, rule: 'activity:apAdopt' };
      g.load([member, end]);
      const later = opRow(1052, 'f', { id: 'u9' }, { k: 1 });
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    it('a replayed op row whose first row was cut keeps the op\'s window from that first row', () => {
      const g = new ActionGrouper();
      const kept = opRow(2000, 'policy:update', { id: 'x1', name: 'activity:apAdopt' });
      kept.action.group = { anchor: 100, rule: 'activity:apAdopt' };
      g.load([kept]);
      const late = opRow(2601, 'policy:update', { id: 'x1', name: 'activity:apAdopt' });
      g.group(late);
      expect(late.action.group).to.eql({ anchor: 2601, rule: 'activity:apAdopt' });
    });

    // a rule id equals an op name, so a saved group named like the op may come from a rule, not the op
    it('replay never joins two ops a rule grouped while op grouping was off', () => {
      const g = new ActionGrouper();
      const first = opRow(100, 'policy:create', { id: 'd1', name: 'dmz-save' });
      first.action.group = { anchor: 100, rule: 'dmz-save' };
      const second = opRow(101, 'policy:create', { id: 'd2', name: 'dmz-save' });
      second.action.group = { anchor: 100, rule: 'dmz-save' };
      g.load([first, second]);
      const next = opRow(102, 'policy:update', { id: 'd2', name: 'dmz-save' });
      g.group(next);
      // a link to 101 would carry 101's saved link to the other op's row at 100
      expect(next.action.group).to.eql({ anchor: 102, rule: 'dmz-save' });
    });

    it('replay opens no op on a row a stale row\'s saved link made stale', () => {
      const g = new ActionGrouper();
      const first = opRow(100, 'policy:create', { id: 'd1', name: 'dmz-save' });
      first.action.group = { anchor: 100, rule: 'dmz-save' };
      const second = opRow(101, 'policy:create', { id: 'd2', name: 'dmz-save' });
      second.action.group = { anchor: 100, rule: 'dmz-save' };
      g.load([first, second]);
      // readers join 100 and 101: a new row of op d1 linked to 100 would join op d2's row
      const more = opRow(102, 'policy:update', { id: 'd1', name: 'dmz-save' });
      g.group(more);
      expect(more.action.group).to.eql({ anchor: 102, rule: 'dmz-save' });
    });

    it('replay keeps an activity closed whose saved rows came before its begin, after the clock stepped back', () => {
      const g = new ActionGrouper();
      const begin = row(200, 'activity:begin', { activityId: 'imp', kind: 'import' });
      const member = row(100, 'x', { k: 1 });
      member.action.group = { anchor: 200, rule: 'activity:import' };
      const end = row(110, 'activity:end', { activityId: 'imp' });
      end.action.group = { anchor: 200, rule: 'activity:import' };
      g.load(_.sortBy([begin, member, end], 'ts'));
      const later = row(210, 'x', { k: 2 });
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    it('replay opens no op on a row a stale row saved earlier links to', () => {
      const g = new ActionGrouper();
      // the clock stepped back: op d2's row at 90 was linked to op d1's first row at 100
      const second = opRow(90, 'policy:create', { id: 'd2', name: 'dmz-save' });
      second.action.group = { anchor: 100, rule: 'dmz-save' };
      const first = opRow(100, 'policy:create', { id: 'd1', name: 'dmz-save' });
      first.action.group = { anchor: 100, rule: 'dmz-save' };
      g.load([second, first]);
      const more = opRow(102, 'policy:update', { id: 'd1', name: 'dmz-save' });
      g.group(more);
      expect(more.action.group).to.eql({ anchor: 102, rule: 'dmz-save' });
    });

    it('a replayed activity end closes its op even when the begin was cut', () => {
      const g = new ActionGrouper();
      const member = opRow(110, 'policy:update', { id: 'a1', name: 'activity:import' });
      member.action.group = { anchor: 100, rule: 'activity:import' };
      const end = opRow(120, 'activity:end', { id: 'a1', name: 'activity:import' }, { activityId: 'act-2' });
      end.action.group = { anchor: 100, rule: 'activity:import' };
      g.load([member, end]);
      const after = opRow(130, 'policy:update', { id: 'a1', name: 'activity:import' });
      g.group(after);
      expect(after.action.group).to.eql({ anchor: 130, rule: 'activity:import' });
    });

    it('an op whose first row was cut starts over after a restart, whatever the replay holds', () => {
      const g = new ActionGrouper();
      const kept = opRow(200, 'policy:update', { id: 'x2', name: 'qos-rule-edit' });
      kept.action.group = { anchor: 100, rule: 'qos-rule-edit' };
      g.load([kept]);
      const soon = opRow(250, 'policy:update', { id: 'x2', name: 'qos-rule-edit' });
      g.group(soon);
      expect(soon.action.group).to.eql({ anchor: 250, rule: 'qos-rule-edit' });
    });

    it('a replayed end under an unnamed op leaves no op of its flow open when the begin was cut', () => {
      const g = new ActionGrouper();
      const member = opRow(110, 'policy:update', { id: 'a3', name: 'activity:import' });
      member.action.group = { anchor: 100, rule: 'activity:import' };
      const end = opRow(120, 'activity:end', { id: 'a3' }, { activityId: 'act-3' });
      end.action.group = { anchor: 100, rule: 'activity:import' };
      g.load([member, end]);
      const after = opRow(130, 'policy:update', { id: 'a3', name: 'activity:import' });
      g.group(after);
      expect(after.action.group).to.eql({ anchor: 130, rule: 'activity:import' });
    });

    it('a replayed end under another op still closes its activity', () => {
      const g = new ActionGrouper();
      const begin = opRow(100, 'activity:begin', { id: 'A', name: 'activity:import' }, { activityId: 'flow', kind: 'import' });
      const end = opRow(110, 'activity:end', { id: 'B', name: 'activity:import' }, { activityId: 'flow' });
      end.action.group = { anchor: 100, rule: 'activity:import' };
      g.load([begin, end]);
      const later = row(120, 'f', { k: 9 });
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    // saved links the current grouper would not make (a rule while op grouping was off, a cut window) lead
    // to rows of other actions: no new row may link to such a row
    it('replay reuses no row whose saved group the grouper would not make again', () => {
      const g = new ActionGrouper();
      const a = row(100, 'a', { k: 1 });
      const ruled = opRow(101, 'policy:update', { id: 'B', name: 'qos-rule-edit' });
      ruled.action.group = { anchor: 100, rule: 'legacy-rule' };
      const collector = opRow(200, 'policy:update', { id: 'C', name: 'dmz-save' });
      collector.action.group = { anchor: 200, rule: 'dmz-save', followers: [{ ts: 150, rule: 'pre' }] };
      g.load([a, ruled, collector]);
      const b2 = opRow(102, 'policy:update', { id: 'B', name: 'qos-rule-edit' });
      const c2 = opRow(201, 'policy:update', { id: 'C', name: 'dmz-save' });
      [b2, c2].forEach(r => g.group(r));
      expect(b2.action.group).to.eql({ anchor: 102, rule: 'qos-rule-edit' });
      expect(c2.action.group).to.eql({ anchor: 201, rule: 'dmz-save' });
    });

    it('a replayed untagged row linked to a named op row is no rule anchor', () => {
      const g = new ActionGrouper();
      const named = opRow(100, 'x', { id: 'N', name: 'dmz-save' });
      named.action.group = { anchor: 100, rule: 'dmz-save' };
      const linked = row(101, 'a', { k: 1 });
      linked.action.group = { anchor: 100, rule: 'pf' };
      g.load([named, linked]);
      const later = row(102, 'f', { k: 1 });
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    // a stale row's saved links reach rows that carry no group of their own: readers still join them through it
    it('replay reuses no row a stale row\'s saved followers or anchor point at', () => {
      const g = new ActionGrouper();
      // saved while op grouping was off: B collected A as a follower, C anchored on D
      const a = row(100, 'a', { k: 1 });
      const b = opRow(101, 'x', { id: 'B', name: 'dmz-save' });
      b.action.group = { followers: [{ ts: 100, rule: 'pre' }] };
      const d = row(110, 'a', { k: 2 });
      const c = opRow(111, 'x', { id: 'C', name: 'qos-rule-edit' });
      c.action.group = { anchor: 110, rule: 'legacy-rule' };
      g.load([a, b, d, c]);
      const f1 = row(112, 'f', { k: 1 });
      const f2 = row(113, 'f', { k: 2 });
      [f1, f2].forEach(r => g.group(r));
      expect(f1.action).to.not.have.property('group');
      expect(f2.action).to.not.have.property('group');
    });

    it('replay reuses no row in the replayed group of a row a stale row points at', () => {
      const a = row(100, 'a', { k: 1 });
      const e = row(101, 'f', { k: 1 }); // replay links it to a again
      e.action.group = { anchor: 100, rule: 'pf' };
      const b = opRow(102, 'x', { id: 'B', name: 'dmz-save' });
      b.action.group = { followers: [{ ts: 100, rule: 'pre' }] };
      withRules(LINK.concat([{ id: 'pf2', anchor: { action: { item: 'f' } }, followers: [{ action: { item: 'g' } }],
        link: [{ anchor: 'action.value.k', follower: 'action.value.k' }], windowSec: 60 }]), { activity: { idleSec: 60, maxSec: { default: 600 } } });
      const g = new ActionGrouper();
      g.load([a, e, b]);
      const later = row(103, 'g', { k: 1 });
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    // the row cache keeps keepSec (60 s here), an op stays open for maxSec (600 s): a stale row can name an
    // anchor whose row is gone while its op or activity is still open
    it('replay closes an op a stale row links to after its row left the row cache', () => {
      const g = new ActionGrouper();
      const a = opRow(100, 'policy:create', { id: 'A', name: 'dmz-save' });
      a.action.group = { anchor: 100, rule: 'dmz-save' };
      const b = opRow(400, 'policy:update', { id: 'B', name: 'qos-rule-edit' });
      b.action.group = { anchor: 100, rule: 'qos-rule-edit' };
      g.load([a, b]);
      const more = opRow(401, 'policy:update', { id: 'A', name: 'dmz-save' });
      g.group(more);
      expect(more.action.group).to.eql({ anchor: 401, rule: 'dmz-save' });
    });

    it('replay closes an open activity a stale row links to after its begin left the row cache', () => {
      const g = new ActionGrouper();
      const begin = row(100, 'activity:begin', { activityId: 'imp1', kind: 'import' });
      const m1 = row(150, 'x', {}); m1.action.group = { anchor: 100, rule: 'activity:import' };
      const m2 = row(200, 'x', {}); m2.action.group = { anchor: 100, rule: 'activity:import' };
      const stale = opRow(230, 'policy:update', { id: 'S', name: 'qos-rule-edit' });
      stale.action.group = { anchor: 100, rule: 'activity:import' };
      g.load([begin, m1, m2, stale]);
      const later = row(240, 'x', {});
      g.group(later);
      expect(later.action).to.not.have.property('group');
    });

    it('replay drops an ended activity a stale row links to after its begin left the row cache', () => {
      const g = new ActionGrouper();
      const begin = row(100, 'activity:begin', { activityId: 'imp2', kind: 'import' });
      const m1 = row(150, 'x', {}); m1.action.group = { anchor: 100, rule: 'activity:import' };
      // 150 s idle: the activity has ended when this row comes
      const stale = opRow(300, 'policy:update', { id: 'S', name: 'qos-rule-edit' });
      stale.action.group = { anchor: 100, rule: 'activity:import' };
      g.load([begin, m1, stale]);
      const lateEnd = row(310, 'activity:end', { activityId: 'imp2' });
      g.group(lateEnd);
      expect(lateEnd.action).to.not.have.property('group');
    });

    it('keeps at most a bounded number of open ops per phone', () => {
      const g = new ActionGrouper();
      for (let i = 0; i < 300; i++) g.group(opRow(100 + i / 100, 'policy:update', { id: `burst-${i}`, name: 'dmz-save' }));
      expect(g.phone('phone-a').ops.size).to.be.at.most(64);
    });

    it('rules never join an unnamed op row with a named op row, either way', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'a', { id: 'n1', name: 'x' }, { k: 1 }), opRow(101, 'f', { id: 'u5' }, { k: 1 }),
        opRow(200, 'a', { id: 'u6' }, { k: 2 }), opRow(201, 'f', { id: 'n2', name: 'y' }, { k: 2 })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
      expect(rows[3].action.group).to.eql({ anchor: 201, rule: 'y' });
    });

    it('op rows never link with rule rows', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'a', { id: 'o4', name: 'x' }, { k: 1 }), row(101, 'f', { k: 1 })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
    });

    it('different ops stay apart', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'p', { id: 'o5', name: 'x' }), opRow(101, 'p', { id: 'o6', name: 'x' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 101, rule: 'x' });
    });

    it('keeps a named other op out of an open activity', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'act1', kind: 'import' }), opRow(101, 'p', { id: 'o7', name: 'qos-rule-edit' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 101, rule: 'qos-rule-edit' });
    });

    it('folds an unnamed op and the activity\'s own op into an open activity', () => {
      const g = new ActionGrouper();
      const act = { id: 'act2', name: 'activity:import' };
      const rows = [opRow(100, 'activity:begin', act, { activityId: 'act2', kind: 'import' }), opRow(101, 'p', { id: 'o8' }),
        opRow(102, 'p', act), row(103, 'p', {})];
      rows.forEach(r => g.group(r));
      for (const r of rows.slice(1)) expect(r.action.group).to.eql({ anchor: 100, rule: 'activity:import' });
    });

    it('activity end closes the op group', () => {
      const g = new ActionGrouper();
      const act = { id: 'act3', name: 'activity:import' };
      const rows = [opRow(100, 'activity:begin', act, { activityId: 'act3', kind: 'import' }), opRow(101, 'p', act),
        opRow(102, 'activity:end', act, { activityId: 'act3', result: 'success' }), opRow(103, 'p', act)];
      rows.forEach(r => g.group(r));
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'activity:import' });
      expect(rows[3].action.group).to.eql({ anchor: 103, rule: 'activity:import' });
    });

    it('op.enabled false runs the rules', () => {
      withRules(LINK, { op: { enabled: false } });
      const g = new ActionGrouper();
      const rows = [opRow(100, 'a', { id: 'o9', name: 'x' }, { k: 1 }), opRow(101, 'f', { id: 'o10', name: 'y' }, { k: 1 })];
      rows.forEach(r => g.group(r));
      expect(rows[0].action).to.not.have.property('group');
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'pf' });
    });

    it('op group closes after maxSec', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'p', { id: 'o11', name: 'x' }), opRow(800, 'p', { id: 'o11', name: 'x' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 800, rule: 'x' });
    });

    it('idleSecByKind keeps an AP adoption open past idleSec', () => {
      const g = new ActionGrouper();
      const rows = [row(100, 'activity:begin', { activityId: 'ap1', kind: 'apAdopt' }), row(1000, 'p', {}),
        row(2000, 'activity:end', { activityId: 'ap1', result: 'success' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action.group).to.eql({ anchor: 100, rule: 'activity:apAdopt' });
      expect(rows[2].action.group).to.eql({ anchor: 100, rule: 'activity:apAdopt' });
    });

    it('an activity kind named after an Object property still closes', () => {
      const g = new ActionGrouper();
      const act = { id: 'pk1', name: 'activity:__proto__' };
      const rows = [opRow(100, 'activity:begin', act, { activityId: 'pk1', kind: '__proto__' }), row(800, 'p', {}),
        opRow(900, 'p', { id: 'pk2', name: 'activity:constructor' }), opRow(1600, 'p', { id: 'pk2', name: 'activity:constructor' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
      expect(rows[3].action.group).to.eql({ anchor: 1600, rule: 'activity:constructor' });
      expect(g.phone('phone-a').ops.size).to.be.at.most(1);
    });

    it('an end carrying another op leaves that op\'s group alone', () => {
      const g = new ActionGrouper();
      const act = { id: 'e1', name: 'activity:import' };
      const other = { id: 'e2', name: 'dmz-save' };
      const rows = [opRow(100, 'p', other), opRow(101, 'activity:begin', act, { activityId: 'e1', kind: 'import' }),
        opRow(102, 'activity:end', other, { activityId: 'e1', result: 'success' }), opRow(103, 'p', other)];
      rows.forEach(r => g.group(r));
      expect(rows[3].action.group).to.eql({ anchor: 100, rule: 'dmz-save' });
    });

    it('one op id under two names does not join', () => {
      const g = new ActionGrouper();
      const rows = [opRow(100, 'p', { id: 'n1', name: 'qos-rule-edit' }), opRow(101, 'p', { id: 'n1', name: 'dmz-save' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
    });

    it('an op with the activity\'s id under another name stays out of it', () => {
      const g = new ActionGrouper();
      const act = { id: 'n2', name: 'activity:import' };
      const rows = [opRow(100, 'activity:begin', act, { activityId: 'n2', kind: 'import' }), opRow(101, 'p', { id: 'n2', name: 'dmz-save' })];
      rows.forEach(r => g.group(r));
      expect(rows[1].action).to.not.have.property('group');
    });

    it('a rules change drops what was grouped under the old ones', () => {
      const g = new ActionGrouper();
      g.group(opRow(100, 'p', { id: 'c1', name: 'x' }));
      withRules(LINK, { activity: { idleSec: 60, maxSec: { default: 5 } } });
      const r = opRow(110, 'p', { id: 'c1', name: 'x' });
      g.group(r);
      expect(r.action.group).to.eql({ anchor: 110, rule: 'x' });
    });

    it('load rebuilds an open op group', () => {
      const g = new ActionGrouper();
      // as the box saved it, with its group
      const saved = opRow(100, 'p', { id: 'o12', name: 'x' });
      saved.action.group = { anchor: 100, rule: 'x' };
      g.load([saved]);
      const r = opRow(110, 'p', { id: 'o12', name: 'x' });
      g.group(r);
      expect(r.action.group).to.eql({ anchor: 100, rule: 'x' });
    });
  });

  it('reads [] and * in paths', () => {
    const v = ActionGrouper.values({ a: { n: { x: [{ id: 1 }, { id: 2 }], y: [{ id: 3 }] } } }, 'a.n.*[].id');
    expect(v).to.eql([1, 2, 3]);
  });
});
