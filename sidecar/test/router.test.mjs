/**
 * 文件用途：通道表、候选合并与失败退避的自检；全是纯逻辑，不建 socket。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CHANNEL_KINDS, normalizeChannel, mergeCandidates, selectCandidates,
  noteCandidateFailure, noteCandidateSuccess, resetCandidateBackoff,
} from '../src/router.js'

test('八种通道全支持，旧名映射到当前通道名', () => {
  assert.deepEqual([...CHANNEL_KINDS], ['lan', 'ipv6', 'relay', 'tunnel', 'p2p', 'tcp', 'cloudflare', 'custom'])
  for (const kind of CHANNEL_KINDS) assert.equal(normalizeChannel(kind), kind)
  assert.equal(normalizeChannel('cloudflare-quick'), 'cloudflare')
  assert.equal(normalizeChannel('third-party'), 'custom')
  assert.equal(normalizeChannel('从没见过的线路'), 'custom')
})

test('邀请里的多种地址都进候选，去重用最新来源', () => {
  const invitation = {
    routes: [
      { url: 'https://cf.example/', transport: 'http', name: 'Cloudflare' },
      { url: 'tcp://1.2.3.4:18787', transport: 'tcp' },
    ],
    lanUrls: ['http://192.168.1.7:18787/'],
    ipv6Candidates: ['http://[240e::1]:18787'],
    relayUrl: 'https://relay.example',
  }
  const candidates = mergeCandidates(invitation, [])
  assert.deepEqual(candidates.map((item) => item.channel), ['lan', 'ipv6', 'relay', 'tcp', 'cloudflare'])
  assert.equal(candidates[0].url, 'http://192.168.1.7:18787')

  const refreshed = mergeCandidates(invitation, [{ url: 'http://192.168.1.7:18787', channel: 'relay' }])
  assert.equal(refreshed.filter((item) => item.url === 'http://192.168.1.7:18787').length, 1)
  assert.equal(refreshed.find((item) => item.url === 'http://192.168.1.7:18787').source, 'discovered')
})

test('表外线路排最后', () => {
  const candidates = mergeCandidates([
    { url: 'https://unknown.example', channel: '神秘线路' },
    { url: 'http://192.168.1.7:18787', channel: 'lan' },
  ], [])
  assert.deepEqual(candidates.map((item) => item.channel), ['lan', 'custom'])
})

test('失败后退避，冷却结束或成功后恢复原顺序', () => {
  resetCandidateBackoff()
  const first = { url: 'http://lan-a', channel: 'lan' }
  const second = { url: 'http://lan-b', channel: 'lan' }
  assert.deepEqual(selectCandidates([first, second]).map((item) => item.url), ['http://lan-a', 'http://lan-b'])

  noteCandidateFailure(first.url)
  assert.deepEqual(selectCandidates([first, second]).map((item) => item.url), ['http://lan-b', 'http://lan-a'])

  noteCandidateFailure(first.url, Date.now() - 5_000)
  // 冷却结束只是不再跳过，失败惩罚要等一次成功才清零。
  assert.deepEqual(selectCandidates([first, second]).map((item) => item.url), ['http://lan-b', 'http://lan-a'])
  noteCandidateSuccess(first.url)
  assert.deepEqual(selectCandidates([first, second]).map((item) => item.url), ['http://lan-a', 'http://lan-b'])
  resetCandidateBackoff()
})
