// The one "we looked and it is not there" notice. Used by the router for an unknown hash and by the
// entity pages for an id the data does not hold (a document whose bucket lacks it — api.ts classifies
// a 404 and the SPA fallback's HTML shell alike as `not-found` — a model, an organisation or an
// author name that is not there). A page that renders a typo as an empty list teaches the reader that
// the corpus is empty; this says which thing was not found. It is the view's `h1`, so callers render
// it INSTEAD of their own page, never inside it.

import { useDocumentTitle } from './PageFurniture'

export function NotFound({
  what,
  detail,
  back = { href: '#/docs', label: 'all documents' },
}: {
  what: string
  detail?: string
  back?: { href: string; label: string } | null
}) {
  useDocumentTitle('Not found')
  return (
    <div className="notfound" data-notfound="">
      <h1>Not found</h1>
      <p>{what}</p>
      {detail ? <p className="muted">{detail}</p> : null}
      {back ? <a href={back.href}>← {back.label}</a> : null}
    </div>
  )
}
