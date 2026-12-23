import pg from "pg";
import { config } from "../config.js";

export const pool = new pg.Pool({
  host: config.dbHost,
  port: config.dbPort,
  database: config.dbName,
  user: config.dbUser,
  password: config.dbPassword,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
  query_timeout: 10000,
});

pool.on("error", (err) => {
  console.error("Unexpected error on idle client", err);
});
