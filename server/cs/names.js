// Support persona names. One random female first name per store, picked once
// when the store's CS row is created, then stored. Never shuffled per email.
export const AGENT_NAMES = [
  'Amelia', 'Anna', 'Aria', 'Aurora', 'Avery', 'Bella', 'Camille', 'Chloe',
  'Clara', 'Daisy', 'Elena', 'Eliana', 'Ella', 'Ellie', 'Emilia', 'Emma',
  'Eva', 'Evelyn', 'Freya', 'Gia', 'Grace', 'Hannah', 'Hazel', 'Isla',
  'Ivy', 'Josephine', 'Julia', 'Layla', 'Lily', 'Luna', 'Maya', 'Mia',
  'Naomi', 'Nora', 'Olivia', 'Penelope', 'Piper', 'Quinn', 'Ruby', 'Sienna',
  'Sofia', 'Sophia', 'Stella', 'Violet', 'Willow', 'Zoe',
];

export function pickAgentName(random = Math.random) {
  const index = Math.floor(random() * AGENT_NAMES.length);
  return AGENT_NAMES[Math.min(index, AGENT_NAMES.length - 1)];
}

export function defaultSignature(agentName, storeName) {
  return `${agentName} | ${storeName} Customer Support`;
}
