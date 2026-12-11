import { runScan } from "./scan-job.js";
import { pool } from "../db.js";

try {
  const result = await runScan();
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await pool.end();
}