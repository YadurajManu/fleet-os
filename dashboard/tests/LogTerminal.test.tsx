/** @jsxRuntime automatic @jsxImportSource react */
import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import LogTerminal from '../src/components/LogTerminal.tsx'

test('new log lines scroll the log panel and leave the page where it is', () => {
  const original = Element.prototype.scrollIntoView
  let pageScrolls = 0
  Element.prototype.scrollIntoView = () => void pageScrolls++
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<LogTerminal serviceName="web" lines={['one']} />))
    const panel = host.querySelector<HTMLElement>('.overflow-auto')!
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, value: 900 })
    act(() => root.render(<LogTerminal serviceName="web" lines={['one', 'two']} />))
    assert.equal(panel.scrollTop, 900, 'the panel follows the newest line')
    assert.equal(pageScrolls, 0, 'scrollIntoView moves the whole page')
  } finally {
    act(() => root.unmount())
    host.remove()
    Element.prototype.scrollIntoView = original
  }
})
