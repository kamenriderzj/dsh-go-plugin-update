import assert from 'node:assert/strict'
import { compareVersions, isPrerelease, parseVersion, satisfies } from '../lib/semver.js'
import { test } from 'node:test'

test('parseVersion 识别稳定版与预发布', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.deepEqual(parseVersion('v0.2.2-rc.1'), { major: 0, minor: 2, patch: 2, prerelease: ['rc', 1] })
  assert.equal(parseVersion('latest'), null)
  assert.equal(isPrerelease('0.2.2-rc.1'), true)
  assert.equal(isPrerelease('1.0.0'), false)
})

test('compareVersions 按主次补丁与预发布顺序比较', () => {
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1)
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1)
  assert.equal(compareVersions('0.2.2-rc.1', '0.2.1-rc.2'), 1)
  assert.equal(compareVersions('0.3.0-rc.1', '0.2.9'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
})

test('satisfies 处理常见 DSH 版本范围', () => {
  const range = '>=0.2.1-rc.2 <0.3.0-0'
  assert.equal(satisfies('0.2.2-rc.1', range), true)
  assert.equal(satisfies('0.2.9', range), true)
  assert.equal(satisfies('0.3.0-rc.1', range), false)

  assert.equal(satisfies('1.2.9', '^1.2.3'), true)
  assert.equal(satisfies('2.0.0', '^1.2.3'), false)
  assert.equal(satisfies('0.2.9', '~0.2.1'), true)
  assert.equal(satisfies('0.3.0', '~0.2.1'), false)
  assert.equal(satisfies('0.2.5', '0.2.x'), true)
  assert.equal(satisfies('1.0.0', '0.2.x'), false)
  assert.equal(satisfies('2.1.0', '>=1.0.0 <2.0.0 || >=3.0.0 <4.0.0'), false)
  assert.equal(satisfies('3.1.0', '>=1.0.0 <2.0.0 || >=3.0.0 <4.0.0'), true)
  assert.equal(satisfies('1.0.0', 'not-a-range'), null)
})
