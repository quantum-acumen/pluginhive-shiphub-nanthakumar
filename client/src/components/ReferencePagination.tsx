export function ReferencePagination({ pagination, onChange, label }: {
  pagination?: { page: number; totalPages: number }
  onChange: (page: number) => void
  label: string
}) {
  if (!pagination || pagination.totalPages < 2) return null
  const { page, totalPages } = pagination
  return (
    <nav className="pagination" aria-label={label}>
      <button type="button" disabled={page <= 1} onClick={() => onChange(page - 1)}>Previous</button>
      <span>Page {page} of {totalPages}</span>
      <button type="button" disabled={page >= totalPages} onClick={() => onChange(page + 1)}>Next</button>
    </nav>
  )
}
