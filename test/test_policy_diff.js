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
const { policyDifference } = require('../lib/PolicyDiff.js');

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
    expect(policyDifference({ doh: { state: false, server: '' } }, { doh: {} }, defaults)).to.eql([]);
  });

  it('leaves out only the vpn fields the box writes back itself', () => {
    // VpnManager start()/stop() return these and PolicyManager vpn() stores them, a later full write sends fewer
    const vpn = { state: true, serverNetwork: '10.1.1.0', netmask: '255.255.255.0', localPort: 1194, externalPort: 1194, protocol: 'udp' };
    const stored = { vpn: Object.assign({ serverNetwork6: 'fd01::/64', portmapped: false }, vpn) };
    expect(policyDifference({ vpn }, stored, defaults)).to.eql([]);
    expect(policyDifference({ vpn: Object.assign({}, vpn, { state: false }) }, stored, defaults)).to.eql(['vpn']);
  });

  it('lists a sub-key the request dropped, a speed test back on the automatic server', () => {
    const server = { state: true, cron: '49 2 * * *', vendor: 'ookla', serverId: '3633' };
    const automatic = { state: true, cron: '49 2 * * *' };
    expect(policyDifference({ internet_speedtest: automatic }, { internet_speedtest: server }, {})).to.eql(['internet_speedtest']);
    expect(policyDifference({ internet_speedtest: server }, { internet_speedtest: automatic }, {})).to.eql(['internet_speedtest']);
    // a sub-key sent as false where none is stored is still no change
    expect(policyDifference({ notify: { state: 1, ALARM_INTEL: false } }, { notify: { state: 1 } }, {})).to.eql([]);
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
