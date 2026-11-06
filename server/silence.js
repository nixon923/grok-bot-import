// Built-in SQLite prints an experimental warning on first use. The API is
// stable enough for this desk; keep every other warning visible.
const emit = process.emitWarning;
process.emitWarning = (warning, type, code, ctor) => {
  const message = typeof warning === 'string' ? warning : warning?.message;
  const name = typeof warning === 'string' ? type : warning?.name;
  if (name === 'ExperimentalWarning' && /SQLite/i.test(String(message || ''))) return undefined;
  return emit.call(process, warning, type, code, ctor);
};
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(String(warning.message))) return;
  console.warn(warning.stack || warning.message);
});
