import { createHash, randomUUID } from 'node:crypto';
const hash = (x) => createHash('sha256').update(x).digest('hex');

export function record(db, kind, uri = '', id = randomUUID()) {
  if (process.env.KB_METRICS !== '1') return;
  if (!['read', 'search', 'empty'].includes(kind)) throw new Error('Unknown event');
  db.prepare('INSERT OR IGNORE INTO usage_events VALUES(?,?,?,?)').run(
    hash(id),
    Date.now(),
    kind,
    uri ? hash(uri) : '',
  );
}

export function metrics(db, since = 0, clear = false) {
  if (clear) db.exec('DELETE FROM usage_events');
  return db
    .prepare(
      'SELECT kind,count(*) AS events,count(*)-count(distinct target) AS repeats FROM usage_events WHERE at>=? GROUP BY kind',
    )
    .all(since)
    .map((row) => ({ ...row, repeats: row.kind === 'read' ? row.repeats : null }));
}
