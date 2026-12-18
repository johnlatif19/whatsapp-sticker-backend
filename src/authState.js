// حالة جلسة واتساب في Postgres، وكل رقم ليه صفوفه لوحده.
//
// نفس اللي useMultiFileAuthState بيعمله، بس في الداتابيز: صف للـ creds، وصف
// لكل مفتاح Signal، والاتنين متقسمين بـ session_number. القيم بتتخزن بـ
// BufferJSON عشان الـ Buffer مايتلخبطش، وده اللي بيخلي الجلسة تعيش بعد restart.

import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { pool } from './db.js';

const CREDS_ID = 'default';

// jsonb بيرجع object، والـ reviver محتاج string.
const revive = (value) => JSON.parse(JSON.stringify(value), BufferJSON.reviver);

export async function usePostgresAuthState(sessionNumber) {
  const readCreds = async () => {
    const { rows } = await pool.query(
      'select data from public.bot_session_creds where session_number = $1 and id = $2',
      [sessionNumber, CREDS_ID],
    );
    if (rows.length === 0) return null;
    return revive(rows[0].data);
  };

  const writeCreds = async (creds) => {
    await pool.query(
      `insert into public.bot_session_creds (session_number, id, data, updated_at)
       values ($1, $2, $3, now())
       on conflict (session_number, id)
       do update set data = excluded.data, updated_at = now()`,
      [sessionNumber, CREDS_ID, JSON.stringify(creds, BufferJSON.replacer)],
    );
  };

  const stored = await readCreds();
  const creds = stored ?? initAuthCreds();

  const keys = {
    async get(type, ids) {
      const result = {};
      if (!ids || ids.length === 0) return result;
      const { rows } = await pool.query(
        `select id, value from public.bot_session_keys
          where session_number = $1 and type = $2 and id = any($3::text[])`,
        [sessionNumber, type, ids],
      );
      for (const row of rows) {
        if (row.value === null) continue;
        let value = revive(row.value);
        // نفس تحويل الملفات في Baileys: المفتاح ده لازم يتحول لـ proto.
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.create(value);
        }
        result[row.id] = value;
      }
      return result;
    },

    async set(data) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        for (const type of Object.keys(data)) {
          for (const id of Object.keys(data[type])) {
            const value = data[type][id];
            if (value === null || value === undefined) {
              await client.query(
                'delete from public.bot_session_keys where session_number = $1 and type = $2 and id = $3',
                [sessionNumber, type, id],
              );
            } else {
              await client.query(
                `insert into public.bot_session_keys (session_number, type, id, value, updated_at)
                 values ($1, $2, $3, $4, now())
                 on conflict (session_number, type, id)
                 do update set value = excluded.value, updated_at = now()`,
                [sessionNumber, type, id, JSON.stringify(value, BufferJSON.replacer)],
              );
            }
          }
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async clear() {
      await pool.query('delete from public.bot_session_keys where session_number = $1', [sessionNumber]);
    },

    async *listIds(type) {
      const { rows } = await pool.query(
        'select id from public.bot_session_keys where session_number = $1 and type = $2',
        [sessionNumber, type],
      );
      for (const row of rows) yield row.id;
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => writeCreds(creds),
  };
}
