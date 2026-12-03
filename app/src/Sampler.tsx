// The spot-check page's random-document sampler. Predicate builder + a seeded draw, both living in
// the URL hash so a draw is a link: "here are the ten documents I looked at" is a message a reviewer
// can send, and the person who opens it sees the same ten.
//
// All the logic is in sampler.ts (pure, tested); this file is the controls, the counts, and the
// DocList. The counts shown next to the controls are EXACT — a full pass over the document rows —
// because a sampler whose "1,284 match" is itself an estimate cannot be used to decide anything.

import { useEffect, useMemo, useState } from 'react'
import { DocList } from './DocList'
import type { DocRow, FlagKind } from './contracts'
import { FLAG_KINDS } from './contracts'
import { FLAG_LABEL } from './palette'
import {
  DEFAULT_SAMPLER,
  DRAW_SIZES,
  matchingDocs,
  nextSeed,
  sampleSeeded,
  samplerFromHash,
  samplerHash,
} from './sampler'
import type { ModelsFilter, SamplerState } from './sampler'
import { flagKindDocs, rankedCounts } from './verifyStats'
import type { VocabIndex } from './vocab'

/** The window hash, SSR-safe (the render tests run without a DOM). */
function useSamplerHash(): string {
  const [hash, setHash] = useState(() => (typeof window === 'undefined' ? '' : window.location.hash))
  useEffect(() => {
    const on = () => setHash(window.location.hash)
    window.addEventListener('hashchange', on)
    on()
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return hash
}

export function Sampler({
  docs,
  vocab,
  orgName,
}: {
  /** null until the document rows arrive — the spot-check page renders its tables without them */
  docs: DocRow[] | null
  vocab: VocabIndex
  orgName: ReadonlyMap<string, string>
}) {
  const hash = useSamplerHash()
  const state = useMemo(() => samplerFromHash(hash), [hash])

  // Navigating rather than setState: the URL IS the state, so back/forward step through draws and
  // the address bar is always the shareable thing.
  const go = (next: SamplerState) => {
    if (typeof window !== 'undefined') window.location.hash = samplerHash(next)
  }
  const set = <K extends keyof SamplerState>(key: K, value: SamplerState[K]) => go({ ...state, [key]: value })

  const channels = useMemo(() => {
    if (!docs) return []
    const counts = new Map<string, number>()
    for (const d of docs) if (d.ch) counts.set(d.ch, (counts.get(d.ch) ?? 0) + 1)
    return rankedCounts(Object.fromEntries(counts))
  }, [docs])
  const flagDocs = useMemo(() => (docs ? flagKindDocs(docs) : null), [docs])

  const matching = useMemo(() => (docs ? matchingDocs(docs, state) : []), [docs, state])
  const drawn = useMemo(() => sampleSeeded(matching, state.n, state.seed), [matching, state.n, state.seed])

  return (
    <section className="vsampler">
      <h2>Random documents</h2>
      <p className="muted vnote">
        Draws documents at random, without replacement, from every document that matches the choices
        below. The draw is in the address, so it reproduces: copy the address bar, or the link below.
      </p>

      <div className="filters">
        <select
          className="fx"
          aria-label="model roles"
          value={state.models}
          onChange={(e) => set('models', e.target.value as ModelsFilter)}
          title="whether the document gives some catalogue model a role at strength 1 or more"
        >
          <option value="any">with or without model roles</option>
          <option value="with">with model roles</option>
          <option value="without">without model roles</option>
        </select>

        <select
          className="fx"
          aria-label="flag kind"
          value={state.flagKind}
          onChange={(e) => set('flagKind', e.target.value as FlagKind | '')}
          title="the annotation flagged at least one rejected candidate with this kind"
        >
          <option value="">any flags or none</option>
          {FLAG_KINDS.map((k) => (
            <option key={k} value={k}>
              flag: {FLAG_LABEL[k]}
              {flagDocs ? ` (${flagDocs[k].toLocaleString()})` : ''}
            </option>
          ))}
        </select>

        <select
          className="fx"
          aria-label="minimum role strength"
          value={state.minStrength}
          onChange={(e) => set('minStrength', Number(e.target.value))}
          title="some role on some model at least this strong"
        >
          <option value={0}>any role strength</option>
          {[1, 2, 3, 4].map((s) => (
            <option key={s} value={s}>
              a role ≥ {s} on some model
            </option>
          ))}
        </select>

        <select className="fx" aria-label="source channel" value={state.channel} onChange={(e) => set('channel', e.target.value)}>
          <option value="">all channels</option>
          {channels.map((c) => (
            <option key={c.node} value={c.node}>
              {c.node} ({c.count.toLocaleString()})
            </option>
          ))}
        </select>

        <label className="tg" title="count variant models in the model-roles and strength choices">
          <input
            type="checkbox"
            checked={state.includeVariants}
            onChange={(e) => set('includeVariants', e.target.checked)}
          />
          include variant models
        </label>

        <select
          className="fx"
          aria-label="draw size"
          value={state.n}
          onChange={(e) => set('n', Number(e.target.value))}
          title="how many documents to draw"
        >
          {DRAW_SIZES.map((n) => (
            <option key={n} value={n}>
              draw {n}
            </option>
          ))}
        </select>

        <button className="chip" type="button" onClick={() => go({ ...state, seed: nextSeed(state.seed) })}>
          draw again
        </button>
        <button className="chip" type="button" onClick={() => go(DEFAULT_SAMPLER)}>
          reset
        </button>
      </div>

      {docs === null ? (
        <div className="loading vloading">Loading the documents for the sampler…</div>
      ) : (
        <>
          <div className="fstat" data-matching={matching.length} data-drawn={drawn.length}>
            <b>{matching.length.toLocaleString()}</b> of {docs.length.toLocaleString()} documents match ·
            showing {drawn.length} · seed <code>{state.seed}</code>
            {matching.length > 0 && drawn.length < state.n ? (
              <span className="muted"> (fewer documents match than the draw size)</span>
            ) : null}
            <span className="muted">
              {' '}
              · link to this draw <a href={samplerHash(state)}>{samplerHash(state)}</a>
            </span>
          </div>
          <DocList
            rows={drawn}
            vocab={vocab}
            orgName={orgName}
            height="capped"
            empty="No document matches these choices. Loosen one — the count above is exact, not a draw."
          />
        </>
      )}
    </section>
  )
}
