// Built-in filter presets. They live in code so they can't be deleted.
// "Active" means status ACTIVE and not excluded.
export const BUILTIN_PRESETS = [
  {
    id: 'low-roas',
    label: '$19+ · ROAS < 2',
    filters: { status: 'ACTIVE', excluded: 'no', spend: { min: 19 }, roas: { max: 2 } },
    sort: 'spend',
    dir: 'desc',
  },
  {
    id: 'active',
    label: 'Active',
    filters: { status: 'ACTIVE', excluded: 'no' },
    sort: 'spend',
    dir: 'desc',
  },
  {
    id: 'cpc-check',
    label: 'CPC check',
    filters: { status: 'ACTIVE', excluded: 'no', spend: { min: 10 } },
    sort: 'cpc',
    dir: 'desc',
  },
];

export function presetById(id) {
  return BUILTIN_PRESETS.find((preset) => preset.id === id) || null;
}
