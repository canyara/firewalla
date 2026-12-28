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

// an op's display data goes into the action history and on to MSP, a bigger one is not kept
const MAX_DATA_BYTES = 4096;

function fits(data) {
  if (!_.isPlainObject(data)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(data)) <= MAX_DATA_BYTES;
  } catch (err) {
    return false;
  }
}

function sanitize(op) {
  if (!_.isPlainObject(op)) return undefined;
  const out = _.pick(op, ['id', 'name']);
  if (Number.isSafeInteger(op.v)) out.v = op.v;
  if (fits(op.data)) out.data = op.data;
  return out;
}

// Trace.log gets the action without the op's data, which carries device and user names
function forTrace(action) {
  if (!_.has(action, 'op.data')) return action;
  return Object.assign({}, action, { op: _.omit(action.op, 'data') });
}

// the same for a log line, which prints whole objects: a request msg, its envelope ({obj: msg}) or the
// RecordAction event ({action: record})
function forLog(msg) {
  if (_.has(msg, 'data.op.data')) return Object.assign({}, msg, { data: forTrace(msg.data) });
  if (_.has(msg, 'obj.data.op.data')) return Object.assign({}, msg, { obj: forLog(msg.obj) });
  if (_.has(msg, 'action.action.op.data'))
    return Object.assign({}, msg, { action: Object.assign({}, msg.action, { action: forTrace(msg.action.action) }) });
  return msg;
}

module.exports = { sanitize, forTrace, forLog };
