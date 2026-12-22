import pg from "pg";
import { config } from "./config.js";
const { Pool } = pg;
export const pool = new Pool({ max: 5, idleTimeoutMillis: 30000, connectionString: config.databaseUrl, ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: true } : undefined });
export const query = (text, params) => pool.query(text, params);
