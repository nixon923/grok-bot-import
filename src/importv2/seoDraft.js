/**
 * SEO title draft policy: never overwrite the in-progress input from a
 * remote copy refresh while the field is focused or a blur-save is in flight.
 */
export function shouldHoldSeoDraft({ focused = false, saving = false } = {}) {
  return Boolean(focused || saving);
}

export function nextSeoDraft(remoteSeo, localDraft, flags = {}) {
  if (shouldHoldSeoDraft(flags)) return localDraft;
  return remoteSeo || '';
}
