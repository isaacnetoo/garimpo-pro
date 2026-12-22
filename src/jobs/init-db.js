import { readFile } from "node:fs/promises";
import { query, pool } from "../db.js";
try { const sql=await readFile(new URL("../../sql/schema.sql",import.meta.url),"utf8"); await query(sql); console.log("Schema Garimpo Pro aplicado."); }
catch(e){ console.error("Falha ao aplicar schema:",e.code||e.message||e,"— verifique se o Postgres está rodando e se DATABASE_URL está correta."); process.exitCode=1; }
finally{ await pool.end(); }
