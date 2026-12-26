import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { detect, manifestTemplate } from '../src/detect.js'
import { discover, manifestFromDiscovery } from '../src/discover.js'

describe('framework detection', () => {
  let tmp: string

  test('detects Next.js project and generates standalone Dockerfile', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-next-'))
    try {
      await writeFile(join(tmp, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }))
      const d = await detect(tmp)
      assert.equal(d.framework, 'nextjs')
      assert.equal(d.port, 3000)
      assert.equal(d.healthPath, '/')
      assert.ok(d.dockerfile?.includes('.next/standalone'))
      assert.equal(d.hasDockerfile, false)

      const manifest = manifestTemplate('my-next-app', d)
      assert.ok(manifest.includes('build: .'))
      assert.ok(manifest.includes('container_port: 3000'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('detects Vite project and generates nginx alpine Dockerfile', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-vite-'))
    try {
      await writeFile(join(tmp, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6.0.0' } }))
      const d = await detect(tmp)
      assert.equal(d.framework, 'vite')
      assert.equal(d.port, 80)
      assert.equal(d.healthPath, '/')
      assert.ok(d.dockerfile?.includes('nginx:1.27-alpine'))

      const manifest = manifestTemplate('my-vite-app', d)
      assert.ok(manifest.includes('build: .'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('detects Python FastAPI project', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-py-'))
    try {
      await writeFile(join(tmp, 'requirements.txt'), 'fastapi==0.115.0\nuvicorn==0.32.0\n')
      const d = await detect(tmp)
      assert.equal(d.framework, 'python')
      assert.equal(d.port, 8000)
      assert.ok(d.dockerfile?.includes('uvicorn'))
      assert.ok(d.label.includes('FastAPI'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('detects Go project with go.mod', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-go-'))
    try {
      await writeFile(join(tmp, 'go.mod'), 'module github.com/user/myapi\n\ngo 1.24\n')
      const d = await detect(tmp)
      assert.equal(d.framework, 'go')
      assert.equal(d.port, 8080)
      assert.ok(d.dockerfile?.includes('golang:1.24-alpine'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('detects Rust project with Cargo.toml', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-rust-'))
    try {
      await writeFile(join(tmp, 'Cargo.toml'), '[package]\nname = "myservice"\nversion = "0.1.0"\n')
      const d = await detect(tmp)
      assert.equal(d.framework, 'rust')
      assert.equal(d.port, 8080)
      assert.ok(d.dockerfile?.includes('cargo build --release'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('detects Rails ahead of frontend tooling and preserves the Ruby version', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-rails-'))
    try {
      await writeFile(join(tmp, 'Gemfile'), 'ruby "3.3.6"\ngem "rails", "~> 7.2"\ngem "pg"\n')
      await writeFile(join(tmp, '.ruby-version'), '3.3.6\n')
      await writeFile(join(tmp, 'package.json'), JSON.stringify({ devDependencies: { vite: '^6' } }))
      const d = await detect(tmp)
      assert.equal(d.framework, 'ruby')
      assert.equal(d.label, 'Ruby on Rails')
      assert.equal(d.port, 3000)
      assert.equal(d.healthPath, null)
      assert.ok(d.dockerfile?.includes('FROM ruby:3.3.6-slim AS builder'))
      assert.ok(d.dockerfile?.includes('FROM ruby:3.3.6-slim\n'))
      assert.ok(d.dockerfile?.includes('["bundle","exec","rails","server","-b","0.0.0.0","-p","3000"]'))
      const manifest = parse(manifestTemplate('rails-app', d))
      assert.equal(manifest.services['rails-app'].container_port, 3000)
      assert.equal(manifest.services['rails-app'].health, undefined)

      const discovery = await discover(tmp)
      assert.equal(discovery.services.length, 1)
      assert.deepEqual(discovery.services[0]!.engines, ['postgres'])
      const generated = parse(manifestFromDiscovery(discovery, { node: 'db-node' }).manifest)
      assert.equal(generated.databases.db.engine, 'postgres')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('generates Rack commands for Puma and rackup', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-rack-'))
    try {
      await writeFile(join(tmp, 'Gemfile'), "ruby '~> 3.2'\ngem 'rack'\ngem 'puma'\n")
      await writeFile(join(tmp, 'config.ru'), 'run MyApp\n')
      const puma = await detect(tmp)
      assert.equal(puma.label, 'Ruby (Rack)')
      assert.ok(puma.dockerfile?.includes('FROM ruby:3.2-slim'))
      assert.ok(puma.dockerfile?.includes('["bundle","exec","puma","-b","tcp://0.0.0.0:3000","config.ru"]'))

      await writeFile(join(tmp, 'Gemfile'), "gem 'rackup'\n")
      await writeFile(join(tmp, '.ruby-version'), '3.3; touch /tmp/unsafe\n')
      const rackup = await detect(tmp)
      assert.ok(rackup.dockerfile?.includes('FROM ruby:3.4-slim'))
      assert.ok(rackup.dockerfile?.includes('["bundle","exec","rackup","--host","0.0.0.0","--port","3000","config.ru"]'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('does not treat a Ruby library as a web service', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-gem-'))
    try {
      await writeFile(join(tmp, 'Gemfile'), "gem 'rack-test'\n# gem 'rails'\n")
      assert.equal((await detect(tmp)).framework, 'unknown')
      assert.equal((await discover(tmp)).services.length, 0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('preserves existing Dockerfile and detects its EXPOSE port', async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fleet-test-df-'))
    try {
      await writeFile(join(tmp, 'Dockerfile'), 'FROM alpine:latest\nEXPOSE 9000\nCMD ["./server"]\n')
      const d = await detect(tmp)
      assert.equal(d.hasDockerfile, true)
      assert.equal(d.dockerfile, null)
      assert.equal(d.port, 9000)

      const manifest = manifestTemplate('custom', d)
      assert.ok(manifest.includes('build: .'))
      assert.ok(manifest.includes('container_port: 9000'))
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
