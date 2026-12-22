import "dotenv/config";
import { testShopeeConnection } from "../src/collectors/shopee/index.js";
try { console.log(JSON.stringify(await testShopeeConnection(), null, 2)); } catch (error) { console.error(error.message); process.exitCode=1; }
