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
const { policyDifference, storedForm } = require('../lib/PolicyDiff.js');

describe('policyDifference', () => {
  // the keys of Monitorable.defaultPolicy() these cases use
  const defaults = { doh: { state: false }, safeSearch: { state: false }, monitor: true, acl: true, adblock: false, tags: [] };

  it('compares a key never stored against its default', () => {
    // a device whose policy was never saved in full, and the App's first full write
    const sent = { doh: { state: false }, safeSearch: { state: false }, monitor: true, acl: true, adblock: false, tags: [] };
    expect(policyDifference(sent, { tags: [] }, defaults)).to.eql([]);
    expect(policyDifference({ doh: { state: false } }, {}, defaults)).to.eql([]);
    expect(policyDifference({ monitor: true }, {}, defaults)).to.eql([]);
  });

  it('still lists a real change, also of a key never stored', () => {
    expect(policyDifference({ doh: { state: true }, monitor: true }, { monitor: true }, defaults)).to.eql(['doh']);
    expect(policyDifference({ monitor: false }, {}, defaults)).to.eql(['monitor']);
    expect(policyDifference({ adblock: true }, { adblock: false }, defaults)).to.eql(['adblock']);
    // a key without a default compares with nothing, as before
    expect(policyDifference({ qos: { state: true } }, {}, defaults)).to.eql(['qos']);
  });

  it('takes a stored value over the default', () => {
    expect(policyDifference({ monitor: true }, { monitor: false }, defaults)).to.eql(['monitor']);
  });

  it('counts false, null, empty string and missing as one value', () => {
    expect(policyDifference({ adblock: false, family: null, note: '' }, {}, {})).to.eql([]);
  });

  it('keeps a sub-key sent as false apart from a missing one inside an object', () => {
    // networkApiAccess, default-on notify fields and MonitorablePolicyPlugin tell false from missing
    expect(policyDifference({ apiAccess: {} }, { apiAccess: { enabled: false } }, {})).to.eql(['apiAccess']);
    expect(policyDifference({ notify: { state: 1, phone_paired: false } }, { notify: { state: 1 } }, {})).to.eql(['notify']);
    expect(policyDifference({ ntp_redirect: {} }, { ntp_redirect: { state: false } }, {})).to.eql(['ntp_redirect']);
    expect(policyDifference({ doh: { state: false, server: '' } }, { doh: {} }, defaults)).to.eql(['doh']);
    expect(policyDifference({ doh: { state: false } }, { doh: { state: false } }, defaults)).to.eql([]);
  });

  it('leaves out a sub-key the setter merges back from the stored object', () => {
    // HostManager.setPolicyAsync() merges the stored dnsmasq and vpn into the request's
    const stored = { dnsmasq: { secondaryDnsServers: ['1.1.1.1'], alternativeDnsServers: ['8.8.8.8'] }, vpn: { state: true, noSNAT: true } };
    const merged = ['dnsmasq', 'vpn'];
    expect(policyDifference({ dnsmasq: { secondaryDnsServers: ['1.1.1.1'] } }, stored, defaults, { merged })).to.eql([]);
    expect(policyDifference({ vpn: { state: true } }, stored, defaults, { merged })).to.eql([]);
    expect(policyDifference({ vpn: { state: false } }, stored, defaults, { merged })).to.eql(['vpn']);
    expect(policyDifference({ vpn: { state: true, noSNAT: false } }, stored, defaults, { merged })).to.eql(['vpn']);
    // a target whose setter replaces the object: the dropped sub-key is a change
    expect(policyDifference({ dnsmasq: { secondaryDnsServers: ['1.1.1.1'] } }, stored, defaults)).to.eql(['dnsmasq']);
  });

  it('takes the change a processor decided for its key', () => {
    // a port forward removal of a forward the box does not have changes nothing
    expect(policyDifference({ portforward: { state: false, dport: 80 } }, {}, defaults, { decided: { portforward: false } })).to.eql([]);
    expect(policyDifference({ portforward: { state: false, dport: 80 } }, {}, defaults, { decided: { portforward: true } })).to.eql(['portforward']);
  });

  it('compares tag lists the way the setter stores them', () => {
    const value = storedForm({ tags: [5], userTags: [7, '8'], deviceTags: [], ssidTags: [9], acl: [1] });
    expect(value).to.eql({ tags: ['5'], userTags: ['7', '8'], deviceTags: [], ssidTags: ['9'], acl: [1] });
    expect(policyDifference(storedForm({ tags: [5] }), { tags: ['5'] }, defaults)).to.eql([]);
    expect(policyDifference(storedForm({ tags: [5, 6] }), { tags: ['5'] }, defaults)).to.eql(['tags']);
  });

  it('leaves out the vpn fields the box writes back itself on the system target', () => {
    // VpnManager start()/stop() return these and PolicyManager vpn() stores them, a later full write sends fewer;
    // the system setter merges them back
    const vpn = { state: true, serverNetwork: '10.1.1.0', netmask: '255.255.255.0', localPort: 1194, externalPort: 1194, protocol: 'udp' };
    const stored = { vpn: Object.assign({ serverNetwork6: 'fd01::/64', portmapped: false }, vpn) };
    expect(policyDifference({ vpn }, stored, defaults, { merged: ['vpn'] })).to.eql([]);
    expect(policyDifference({ vpn: Object.assign({}, vpn, { state: false }) }, stored, defaults, { merged: ['vpn'] })).to.eql(['vpn']);
  });

  it('lists a sub-key the request dropped, a speed test back on the automatic server', () => {
    const server = { state: true, cron: '49 2 * * *', vendor: 'ookla', serverId: '3633' };
    const automatic = { state: true, cron: '49 2 * * *' };
    expect(policyDifference({ internet_speedtest: automatic }, { internet_speedtest: server }, {})).to.eql(['internet_speedtest']);
    expect(policyDifference({ internet_speedtest: server }, { internet_speedtest: automatic }, {})).to.eql(['internet_speedtest']);
    // a sub-key sent as false where none is stored is a change: notify reads a missing default-on type as on
    expect(policyDifference({ notify: { state: 1, ALARM_INTEL: false } }, { notify: { state: 1 } }, {})).to.eql(['notify']);
    expect(policyDifference({ app: { family: { state: false } } }, { app: { family: { state: true } } }, {})).to.eql(['app']);
  });

  it('keeps a null state apart from false inside an object, null is disabled and false unset', () => {
    // SafeSearchPlugin and DNSCryptPlugin: state false follows the group or network, state null turns it off
    expect(policyDifference({ safeSearch: { state: false } }, { safeSearch: { state: null } }, defaults)).to.eql(['safeSearch']);
    expect(policyDifference({ doh: { state: null } }, { doh: { state: false } }, defaults)).to.eql(['doh']);
    expect(policyDifference({ doh: { state: null } }, {}, defaults)).to.eql(['doh']);
    expect(policyDifference({ safeSearch: { state: false } }, {}, defaults)).to.eql([]);
  });

  it('compares lists and values of another type as a whole', () => {
    expect(policyDifference({ tags: ['1'] }, { tags: ['1', '2'] }, defaults)).to.eql(['tags']);
    expect(policyDifference({ doh: true }, { doh: { state: true } }, defaults)).to.eql(['doh']);
  });

  it('reads nothing from a missing stored policy or defaults', () => {
    expect(policyDifference({ monitor: true }, null, null)).to.eql(['monitor']);
    expect(policyDifference({ monitor: false }, undefined, undefined)).to.eql([]);
  });
});
