'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { ApiClient } = require('../src/modules/apiClient');

function fixture(t) {
  const client = new ApiClient();
  let reply;
  t.mock.method(axios, 'get', async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  return response => {
    reply = response;
    return client.fetchInventory('fixture-account', 'fixture-session');
  };
}

function failure(reason) {
  return { data: null, nonceExpired: reason === 'session-expired', reason };
}

test('inventory polling accepts both JSON and decoded inventory without scanning items for errors', async t => {
  const fetch = fixture(t);
  const inventory = { PlayerLevel: 4, Items: [{ Name: 'INVALID_NONCE' }] };
  for (const data of [JSON.stringify(inventory), inventory]) {
    assert.deepEqual(await fetch({ status: 200, data }), { data: inventory, nonceExpired: false });
  }
});

test('empty, short, malformed and unsuccessful responses are retryable', async t => {
  const fetch = fixture(t);
  assert.deepEqual(await fetch(null), failure('invalid-response'));
  for (const data of ['', null, 'null', '[]', '{}', 'true', 'oops', '{"PlayerLevel":', '<html>unavailable</html>',
    '{"Items":[{"Name":"INVALID_NONCE"}', { error: 'private response' }, { success: false, message: 'private response' }]) {
    assert.deepEqual(await fetch({ status: 200, data }), failure('invalid-response'));
  }
});

test('only explicit inventory session rejections expire a session', async t => {
  const fetch = fixture(t);
  for (const data of ['INVALID_NONCE', 'Log-in expired', '{"error":"INVALID_NONCE"}', { message: 'Log-in expired' }]) {
    assert.deepEqual(await fetch({ status: 200, data }), failure('session-expired'));
  }
  const rejection = Object.assign(new Error('private request'), { response: { status: 401, data: 'INVALID_NONCE' } });
  assert.deepEqual(await fetch(rejection), failure('session-expired'));
});

test('inventory errors return only safe categories for both HTTP responses and Axios rejections', async t => {
  const fetch = fixture(t);
  for (const [status, reason] of [[401, 'http-error'], [403, 'http-error'], [408, 'timeout'], [429, 'rate-limited'],
    [500, 'server-error'], [503, 'server-error'], [504, 'timeout']]) {
    const response = { status, data: 'private body', headers: { cookie: 'private' } };
    assert.deepEqual(await fetch(response), failure(reason));
    assert.deepEqual(await fetch(Object.assign(new Error('private request'), { response })), failure(reason));
  }
  for (const [code, reason] of [['ECONNABORTED', 'timeout'], ['ETIMEDOUT', 'timeout'], ['ENOTFOUND', 'network'],
    ['arbitrary private text', 'network']]) {
    const error = Object.assign(new Error('private request'), { code, config: { url: 'private url' } });
    assert.deepEqual(await fetch(error), failure(reason));
  }
});
