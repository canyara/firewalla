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

// unset, the same as util.js difference() counts it at the top level
const isDefault = v => v === undefined || v === null || v === false || v === '';

// fields the box writes into a policy key itself, which a later full write from the App does not send:
// VpnManager start()/stop() return these and PolicyManager vpn() stores them over the request's vpn
const BOX_WRITTEN = {
  vpn: ['state', 'serverNetwork', 'netmask', 'serverNetwork6', 'localPort', 'externalPort', 'portmapped', 'protocol'],
};

// the request's value against the stored one. A sub-key only the stored object has is a change (the request
// dropped it, e.g. a speed test back on the automatic server), unless the box writes that field itself
function same(sent, stored, boxWritten = [], nested = false) {
  // a top-level key keeps util.js difference(): false, null, "" and missing are one value. Inside an object null
  // is a value of its own: a policy state null is disabled, false is unset (SafeSearchPlugin, DNSCryptPlugin)
  const unset = nested ? v => v !== null && isDefault(v) : isDefault;
  if (unset(sent) && unset(stored)) return true;
  if (_.isPlainObject(sent) && _.isPlainObject(stored))
    return _.union(Object.keys(sent), Object.keys(stored).filter(k => !boxWritten.includes(k)))
      .every(k => same(sent[k], stored[k], [], true));
  return _.isEqual(sent, stored);
}

// the keys of a set policy request that change the stored policy (firecommit#3550). A key never stored compares
// against the policy's default (the target's defaultPolicy()), so the App's first full write to a device, group
// or network lists only what it changes, not every key it sends
function policyDifference(value, stored, defaults) {
  if (!_.isPlainObject(value)) return [];
  const has = (o, k) => _.isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
  return Object.keys(value).filter(k => !same(value[k], has(stored, k) ? stored[k] : has(defaults, k) ? defaults[k] : undefined, BOX_WRITTEN[k]));
}

module.exports = { policyDifference };
