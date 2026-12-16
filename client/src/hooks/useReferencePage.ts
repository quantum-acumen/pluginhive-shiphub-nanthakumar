import { useEffect, useState } from 'react'
import type { ReferencePage } from '../api/references'

export function useReferencePage<T>(fetchPage: (page: number) => Promise<ReferencePage<T>>) {
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<ReferencePage<T>>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    fetchPage(page).then((value) => {
      if (!active) return
      if (page > 1 && page > value.pagination.totalPages) {
        setPage(Math.max(1, value.pagination.totalPages))
        return
      }
      setResult(value)
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'Unable to load the directory.')
    })
    return () => { active = false }
  }, [fetchPage, page, revision])

  function changePage(nextPage: number) {
    if (nextPage === page) return
    setResult(undefined)
    setError('')
    setPage(nextPage)
  }

  function refresh() {
    setResult(undefined)
    setError('')
    setRevision((value) => value + 1)
  }

  return { result, error, loading: !result && !error, changePage, refresh }
}

