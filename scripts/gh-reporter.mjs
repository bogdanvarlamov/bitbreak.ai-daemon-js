// node:test reporter that turns each failed test into a GitHub Actions error annotation, so the
// failure is visible on the run's summary page without opening the log. Used only on CI, next
// to the normal spec reporter.
//
// When a whole test file fails without a failing test inside it (an uncaught error, or the file's
// process exiting), the reason is usually only on that file's stderr, so the end of it is added.
const stderr = new Map();
const keep = (file, text) => {
  const prev = stderr.get(file) || '';
  stderr.set(file, (prev + text).slice(-4000));
};

const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const rel = (file) =>
  file ? file.replace(process.cwd() + (process.platform === 'win32' ? '\\' : '/'), '').replace(/\\/g, '/') : '';

export default async function* githubAnnotations(source) {
  for await (const event of source) {
    if (event.type === 'test:stderr' || event.type === 'test:stdout') {
      if (event.data?.file) keep(event.data.file, event.data.message);
      continue;
    }
    if (event.type !== 'test:fail') continue;
    const { name, details, file, line, nesting } = event.data;
    const err = details?.error?.cause ?? details?.error;
    const isSuite = details?.type === 'suite';
    // A suite fails when a test inside it fails; that test has its own annotation.
    if (isSuite && err?.failureType === 'subtestsFailed') continue;
    let message = String(err?.stack || err?.message || err || 'failed');
    // A file-level failure (nesting 0, no test of its own): show what the file printed.
    if (nesting === 0 && file && stderr.has(file)) message += `\n--- end of output ---\n${stderr.get(file)}`;
    const where = file ? `file=${rel(file)},line=${line ?? 1},` : '';
    yield `::error ${where}title=${String(name)
      .replace(/[,:\r\n]/g, ' ')
      .slice(0, 200)}::${esc(message.slice(-6000))}\n`;
  }
}
