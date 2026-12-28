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

// unset, the same as util.js difference() counts it
const isDefault = v => v === undefined || v === null || v === false || v === '';

// the request's value against the stored one: of two objects only the sub-keys the request sent count, the box
// adds keys of its own (vpn gets serverNetwork6 and portmapped) that a later full write does not send
function same(sent, stored) {
  if (isDefault(sent) && isDefault(stored)) return true;
  if (_.isPlainObject(sent) && _.isPlainObject(stored))
    return Object.keys(sent).every(k => same(sent[k], stored[k]));
  return _.isEqual(sent, stored);
}

// the keys of a set policy request that change the stored policy (firecommit#3550). A key never stored compares
// against the policy's default (the target's defaultPolicy()), so the App's first full write to a device, group
// or network lists only what it changes, not every key it sends
function policyDifference(value, stored, defaults) {
  if (!_.isPlainObject(value)) return [];
  const has = (o, k) => _.isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, k);
  return Object.keys(value).filter(k => !same(value[k], has(stored, k) ? stored[k] : has(defaults, k) ? defaults[k] : undefined));
}

module.exports = { policyDifference };
