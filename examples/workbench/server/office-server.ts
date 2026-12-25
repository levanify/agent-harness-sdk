/** Agent Office, from its built package. Runs in Bun, as a process of its own. */
import { readPeople } from "@agent-access/client";
import { startServer } from "@office/server";

export type OfficeSettings = {
  address: string;
  port: number;
  page: string;
  files: string;
  database: { port: number; password: string };
  /** Tells Office that it is part of the workbench. */
  host: { HOST_APP_URL: string; HOST_APP_SECRET: string };
};
const { address, port, page, files, database, host }: OfficeSettings = JSON.parse(
  process.env.OFFICE_SETTINGS ?? "",
);
const { password } = database;

await startServer({
  address,
  port,
  files,
  people: (project) => readPeople(host, { ...project, project: "office" }),
  database: {
    owner: `postgres://office_owner:${password}@localhost:${database.port}/office`,
    password,
  },
  alsoFrom: [page],
});
