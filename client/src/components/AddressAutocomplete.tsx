import { useEffect, useId, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { request } from '../api/request'
import { ApiError } from '../utils/errorHandler'
import '../styles/AddressAutocomplete.css'

export interface AddressSuggestion {
  id: string
  label: string
  description: string
  street: string
  city: string
  region: string
  postalCode: string
  countryCode: 'IN'
}

export default function AddressAutocomplete({ onSelect, onResults }: {
  onSelect: (address: AddressSuggestion) => void
  onResults?: (items: AddressSuggestion[]) => void
}) {
  const id = useId()
  const [input, setInput] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [selected, setSelected] = useState(false)
  const [result, setResult] = useState<{ query: string; items: AddressSuggestion[]; message?: string }>()
  const query = input.trim().replace(/\s+/g, ' ')
  const current = result?.query === query ? result : undefined
  const items = current?.items ?? []
  const expanded = open && items.length > 0

  useEffect(() => {
    if (query.length < 3) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      request<{ items: AddressSuggestion[]; partial?: boolean }>('/api/v1/addresses/suggestions', {
        method: 'POST',
        body: JSON.stringify({ query }),
        signal: controller.signal,
      }).then(({ items, partial }) => {
        if (controller.signal.aborted) return
        setResult({ query, items, message: partial ? 'Results may be incomplete. Try a more specific search or enter the address manually.' : undefined })
        onResults?.(items)
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return
        let message = 'Address suggestions are unavailable. Enter the address manually.'
        if (error instanceof ApiError) {
          if (error.status === 429) message = 'Address search reached its usage limit. Enter the address manually.'
          if (error.code === 'ADDRESS_SEARCH_KEY_REJECTED') message = error.message
          if (error.code === 'ADDRESS_SEARCH_KEY_TYPE') {
            message = import.meta.env.DEV
              ? 'Set a Mappls World publishable (mpk_) key in the server .env and restart the API, or enter the address manually.'
              : error.message
          }
          if (error.code === 'ADDRESS_SEARCH_NOT_CONFIGURED') {
            message = import.meta.env.DEV
              ? 'Set MAPPLS_WORLD_API_KEY in the server .env and restart the API, or enter the address manually.'
              : error.message
          }
        }
        setResult({ query, items: [], message })
      })
    }, 400)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [query, onResults])

  function select(address: AddressSuggestion) {
    onSelect(address)
    setSelected(true)
    setOpen(false)
    setInput('')
    setResult(undefined)
    setActive(-1)
    onResults?.([])
  }

  function handleKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && open && query.length >= 3) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      return
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length) {
      event.preventDefault()
      setOpen(true)
      const next = event.key === 'ArrowDown' ? Math.min(active + 1, items.length - 1)
        : active <= 0 ? items.length - 1 : active - 1
      setActive(next)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (expanded && items[active]) select(items[active])
    }
  }

  return <div className="address-autocomplete" data-field="address-search" onBlur={(event) => {
    if (event.currentTarget.contains(event.relatedTarget)) return
    setOpen(false)
    setActive(-1)
  }}>
    <label htmlFor={id}>Search Indian addresses</label>
    <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={expanded} aria-controls={id + '-options'}
      aria-activedescendant={expanded && active >= 0 ? `${id}-option-${active}` : undefined}
      autoComplete="off" maxLength={150} value={input} placeholder="Street, locality or PIN code"
      onFocus={() => setOpen(true)} onKeyDown={handleKeys}
      onChange={(event) => {
        const next = event.target.value
        if (next.trim().replace(/\s+/g, ' ') !== query) {
          setResult(undefined)
          onResults?.([])
        }
        setInput(next)
        setOpen(true)
        setActive(-1)
      }} />
    <ul id={id + '-options'} className="address-suggestions" role="listbox" aria-label="Suggested addresses" hidden={!expanded}>
      {expanded && items.map((item, index) => <li id={`${id}-option-${index}`} key={item.id} role="option" aria-selected={index === active}
        onMouseDown={(event) => event.preventDefault()} onClick={() => select(item)}>
        <strong>{item.label}</strong>
        {item.description && <span>{item.description}</span>}
      </li>)}
    </ul>
    {open && query.length >= 3 && <div className="address-search-status" role="status">
      {!current ? 'Searching for addresses…' : current.message || (!items.length ? 'No matching Indian addresses. Enter the address manually.' : '')}
    </div>}
    {(expanded || selected) && <a href="https://mappls.world" target="_blank" rel="noreferrer">© MAPPLS</a>}
  </div>
}
