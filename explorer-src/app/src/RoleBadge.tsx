// The role microbadge — the one visual primitive shared by the docs list, the doc page, the matrix
// legend, the model page and the org/person summaries. Colour comes from palette.ts and nowhere
// else; so does the abbreviation, so does the tooltip text.
//
// The chip shows a 4–6 character DISPLAY abbreviation (`ROLE_ABBR`), never the two-letter data code
// (`ROLE_CODE`) that keys the document rows: the codes are a data format and were never legible.
// Every chip carries a `title` with the full role name, its definition, and what the strength number
// means, because an abbreviation without a way to expand it is still a puzzle. `data-role` and
// `data-strength` are hooks for automated checks.

import type { CSSProperties } from 'react'
import { ROLE_ABBR, chipStyle, roleChip, roleTooltip, sortRoles } from './palette'
import type { Role, RolesMap } from './palette'

export function RoleBadge({
  role,
  strength,
  showStrength = false,
  title,
}: {
  role: Role
  strength: number
  showStrength?: boolean
  /** Overrides the default tooltip. Callers that have more context (which node, which quote) pass
   *  their own line and keep the role definition by appending `roleTooltip`. */
  title?: string
}) {
  const paint = roleChip(role, strength)
  return (
    <span
      className="rb paint"
      data-role={role}
      data-strength={strength}
      style={chipStyle(paint) as CSSProperties}
      title={title ?? roleTooltip(role, strength)}
    >
      {ROLE_ABBR[role]}
      {showStrength ? <b>{strength}</b> : null}
    </span>
  )
}

/** A whole `{role: strength}` map, strongest-precedence first. */
export function RoleBadges({
  roles,
  showStrength = false,
}: {
  roles: RolesMap
  showStrength?: boolean
}) {
  const ordered = sortRoles(roles)
  if (ordered.length === 0) return <span className="muted">no role</span>
  return (
    <span className="rbs">
      {ordered.map((r) => (
        <RoleBadge key={r} role={r} strength={roles[r] ?? 0} showStrength={showStrength} />
      ))}
    </span>
  )
}
