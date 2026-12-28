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

const expect = require('chai').expect;
const ActionOp = require('../lib/ActionOp.js');
const ActionOpData = require('../lib/ActionOpData.js');

describe('ActionOpData.sanitize', () => {
  const id = 'eid-1';
  const name = 'rules.rule.created';
  const data = { device: { mac: 'AA:BB:CC:00:00:01', name: 'DYphone' }, group: { tag: '1', name: 'Kids' } };

  // {"a":"..."} is 8 bytes around the string
  const sized = (bytes) => ({ a: 'x'.repeat(bytes - 8) });

  it('keeps id name v data', () => {
    expect(ActionOpData.sanitize({ id, name, v: 1, data })).to.eql({ id, name, v: 1, data });
  });

  it('keeps data of 4096 bytes', () => {
    expect(ActionOpData.sanitize({ id, name, data: sized(4096) }).data).to.eql(sized(4096));
  });

  it('drops data over 4096 bytes and keeps name', () => {
    expect(ActionOpData.sanitize({ id, name, v: 1, data: sized(4097) })).to.eql({ id, name, v: 1 });
  });

  it('counts bytes, not characters', () => {
    expect(ActionOpData.sanitize({ id, name, data: { a: '名'.repeat(1400) } })).to.eql({ id, name });
  });

  it('drops non-object data', () => {
    for (const bad of ['s', 5, true, null, [data], new Date()]) {
      expect(ActionOpData.sanitize({ id, name, data: bad })).to.eql({ id, name });
    }
  });

  it('drops data that cannot be serialized, without throwing', () => {
    const cycle = {}; cycle.self = cycle;
    expect(ActionOpData.sanitize({ id, name, data: cycle })).to.eql({ id, name });
  });

  it('drops a v that is not an integer', () => {
    for (const bad of ['1', 1.5, null, { n: 1 }]) {
      expect(ActionOpData.sanitize({ id, name, v: bad })).to.eql({ id, name });
    }
  });

  it('drops unknown op keys', () => {
    expect(ActionOpData.sanitize({ id, name, v: 1, host: 'h', extra: {} })).to.eql({ id, name, v: 1 });
  });

  it('returns nothing for what is no object', () => {
    for (const bad of [undefined, null, 's', 5, [id]]) {
      expect(ActionOpData.sanitize(bad)).to.equal(undefined);
    }
  });

  // netbot normalizes msg.data first; recordTracelog then stores {mtype, ...data} as the row's action
  it('a row recorded with op data stores the sanitized op', () => {
    const sent = { item: 'policy', value: {}, op: { id, name, v: 1, data, host: 'h' } };
    const row = { action: Object.assign({ mtype: 'cmd' }, ActionOp.normalize(sent)) };
    expect(row.action.op).to.eql({ id, name, v: 1, data });
    const big = { item: 'policy', op: { id, name, v: 1, data: sized(4097) } };
    expect(ActionOp.normalize(big).op).to.eql({ id, name, v: 1 });
  });

  it('takes op data off what goes to the trace log, leaving the recorded action', () => {
    const action = { mtype: 'cmd', item: 'policy', op: { id, name, v: 1, data } };
    expect(ActionOpData.forTrace(action)).to.eql({ mtype: 'cmd', item: 'policy', op: { id, name, v: 1 } });
    expect(action.op.data).to.equal(data);
    const plain = { mtype: 'cmd', item: 'policy', op: { id, name } };
    expect(ActionOpData.forTrace(plain)).to.equal(plain);
    expect(ActionOpData.forTrace(null)).to.equal(null);
  });

  // request log lines print whole objects: the request msg, its envelope and the RecordAction event
  it('takes op data off what goes to a log line, keeping id name v and leaving the input', () => {
    const op = { id, name, v: 1, data };
    const bare = { id, name, v: 1 };
    const msg = { id: 'm1', mtype: 'set', data: { item: 'host', value: {}, op } };
    expect(ActionOpData.forLog(msg)).to.eql({ id: 'm1', mtype: 'set', data: { item: 'host', value: {}, op: bare } });
    const message = { suppressLog: false, obj: msg };
    expect(ActionOpData.forLog(message)).to.eql({ suppressLog: false, obj: ActionOpData.forLog(msg) });
    const event = { type: 'RecordAction', action: { id: 'm1', action: { mtype: 'set', item: 'host', op } } };
    expect(ActionOpData.forLog(event)).to.eql({ type: 'RecordAction', action: { id: 'm1', action: { mtype: 'set', item: 'host', op: bare } } });
    expect([msg.data.op, message.obj.data.op, event.action.action.op]).to.eql([op, op, op]);
    expect(op.data).to.equal(data);
  });

  it('gives a log line anything without op data as it is', () => {
    for (const plain of [undefined, null, 's', { data: { op: { id, name } } }, { type: 'DeviceUpdate' }]) {
      expect(ActionOpData.forLog(plain)).to.equal(plain);
    }
  });
});
