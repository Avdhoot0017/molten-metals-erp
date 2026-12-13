/*
 * Local-only: re-creates the four dev logins that prisma/seed.ts defines.
 *
 * The restored client dump carries the real users, so a browser session
 * minted against the old local database points at a user id that no longer
 * exists and every createdBy foreign key fails. This adds the dev accounts
 * back WITHOUT touching a single restored row - upsert by email, and the
 * seeded emails (@moltenmetals.com) are not any of the client's.
 *
 * Do NOT run `prisma db seed` for this: that script deletes every production
 * record, part, company and inventory row first.
 */
import prisma from "./lib/prisma";
import { hashPassword } from "./lib/auth";

const DEV_USERS = [
  { email: "admin@moltenmetals.com", password: "admin123", name: "Rajesh Kumar", role: "ADMIN" },
  { email: "production@moltenmetals.com", password: "production123", name: "Production Manager", role: "PRODUCTION_MANAGER" },
  { email: "fettling@moltenmetals.com", password: "fettling123", name: "Fettling Manager", role: "FETTLING_MANAGER" },
] as const;

async function main() {
  for (const user of DEV_USERS) {
    const password = await hashPassword(user.password);
    const row = await prisma.user.upsert({
      where: { email: user.email },
      update: { password, isActive: true },
      create: { email: user.email, password, name: user.name, role: user.role, isActive: true },
    });
    console.log(`${row.role.padEnd(19)} ${row.email}`);
  }
  const total = await prisma.user.count();
  const batches = await prisma.productionRecord.count();
  console.log(`\nusers: ${total}   production records still present: ${batches}`);
}

void main().finally(() => prisma.$disconnect());
