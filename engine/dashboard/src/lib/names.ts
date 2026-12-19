// The naming law, one arrangement everywhere a fleet model is named: display name primary,
// canonical id beside it. The display name is operator-authored truth — fleet.yaml's
// metadata.display_name, served on the model's fleet entry — never invented and never derived
// from the id by any surface. When there is none, the canonical id alone is the honest name.

export interface NamedModel {
  id: string
  metadata?: { display_name?: unknown } & Record<string, unknown>
}

/** What a model is called in primary position: the operator's display name, else the id. */
export function displayNameOf(m: NamedModel): string {
  const d = m.metadata?.display_name
  return typeof d === "string" && d.length > 0 ? d : m.id
}

/** True only when an operator-authored display name exists — never for derivations. */
export function hasOwnName(m: NamedModel): boolean {
  return displayNameOf(m) !== m.id
}

/** The full law arrangement as one string, for contexts that cannot carry two spans:
 * "Qwen 4 35B Disciplined · qwen4-35b-a3b-disciplined-i4r". The id alone when there is no
 * display name — repeating it would say nothing twice. */
export function fullNameOf(m: NamedModel): string {
  const d = displayNameOf(m)
  return d === m.id ? m.id : `${d} · ${m.id}`
}
