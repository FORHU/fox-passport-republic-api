import { PrismaClient } from "@prisma/client";
import { seedPassword } from "./seed-safety";
import { hashPassword } from "../../src/utils/password";

// ── Name pools for bulk foxer generation ─────────────────────────────────────
const FIRST_NAMES = [
  "Ana",
  "Bea",
  "Carlos",
  "Diana",
  "Enrique",
  "Faith",
  "Gabriel",
  "Hannah",
  "Ivan",
  "Joy",
  "Kevin",
  "Liza",
  "Miguel",
  "Nina",
  "Oscar",
  "Patricia",
  "Rafael",
  "Sofia",
  "Tristan",
  "Uma",
  "Victor",
  "Wendy",
  "Xavier",
  "Ysa",
  "Zeke",
  "Alyssa",
  "Bryan",
  "Carla",
  "Derek",
  "Elena",
];

const LAST_NAMES = [
  "Reyes",
  "Santos",
  "Cruz",
  "Garcia",
  "Mendoza",
  "Torres",
  "Ramos",
  "Flores",
  "Dela Cruz",
  "Villanueva",
  "Bautista",
  "Aquino",
  "Fernandez",
  "Lopez",
  "Castillo",
  "Rivera",
  "Gonzales",
  "Hernandez",
  "Soriano",
  "Dizon",
  "Pascual",
  "Tan",
  "Lim",
  "Ong",
  "Chua",
  "Aguilar",
  "Mercado",
  "Navarro",
  "Perez",
  "Rosales",
];

const CITIES: { city: string; state: string }[] = [
  { city: "Manila", state: "Metro Manila" },
  { city: "Makati", state: "Metro Manila" },
  { city: "Taguig", state: "Metro Manila" },
  { city: "Quezon City", state: "Metro Manila" },
  { city: "Pasig", state: "Metro Manila" },
  { city: "Cebu City", state: "Cebu" },
  { city: "Davao City", state: "Davao del Sur" },
];


function generateBulkFoxers(
  prefix: string,
  roleType: string[],
  count: number,
  password: string,
) {
  return Array.from({ length: count }, (_, i) => {
    const idx = i + 1;
    const loc = CITIES[idx % CITIES.length];
    const first = FIRST_NAMES[idx % FIRST_NAMES.length];
    const last = LAST_NAMES[idx % LAST_NAMES.length];
    return {
      email: `${prefix}-${String(idx).padStart(2, "0")}@foxers.ph`,
      password,
      name: `${first} ${last}`,
      username: `${prefix}_${String(idx).padStart(2, "0")}`,
      systemRole: "user",
      roleType,
      city: loc.city,
      state: loc.state,
      country: "Philippines",
    };
  });
}

export async function seedUsers(prisma: PrismaClient) {
  // The environment's password, never one written here (seed-safety.ts).
  const SEED_PASSWORD = seedPassword();
  try {
    console.log("Starting user seed...");

    const users = [
      {
        email: "admin@example.com",
        password: SEED_PASSWORD,
        name: "Admin User",
        username: "admin",
        systemRole: "admin",
        // Every supply role an account may hold together, so one login reaches
        // the foxer screens. Not investor: an Investor can not also be a Venue
        // or Event Foxer (users_investor_not_owner). investor@example.com is
        // the Investor account.
        roleType: ["venueFoxer", "eventFoxer", "providerFoxer", "organizer"],
      },
      {
        email: "secretary@example.com",
        password: SEED_PASSWORD,
        name: "Queue Secretary",
        username: "secretary",
        systemRole: "admin_secretary",
        roleType: [],
      },
      {
        email: "mayor@example.com",
        password: SEED_PASSWORD,
        name: "Mayor Santos",
        username: "mayor_santos",
        systemRole: "user",
        roleType: ["venueFoxer"],
        city: "Manila",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "host@example.com",
        password: SEED_PASSWORD,
        name: "Host Reyes",
        username: "host_reyes",
        systemRole: "user",
        roleType: ["eventFoxer"],
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "servicefoxer@example.com",
        password: SEED_PASSWORD,
        name: "Talent Foxer Cruz",
        username: "foxer_service",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "gearfoxer@example.com",
        password: SEED_PASSWORD,
        name: "Equipment Foxer Dela Rosa",
        username: "foxer_gear",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "performerfoxer@example.com",
        password: SEED_PASSWORD,
        name: "Performer Foxer Alvarez",
        username: "foxer_performer",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Cebu City",
        state: "Cebu",
        country: "Philippines",
      },
      {
        email: "investor@example.com",
        password: SEED_PASSWORD,
        name: "Investor Domingo",
        username: "investor_domingo",
        systemRole: "user",
        roleType: ["investor", "providerFoxer"],
        city: "Davao City",
        state: "Davao del Sur",
        country: "Philippines",
      },
      {
        email: "multirole@example.com",
        password: SEED_PASSWORD,
        name: "Multi Role Villanueva",
        username: "multirole",
        systemRole: "user",
        roleType: ["eventFoxer", "venueFoxer", "providerFoxer"],
        city: "Pasig",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "user@example.com",
        password: SEED_PASSWORD,
        name: "Regular User",
        username: "regular",
        systemRole: "user",
        roleType: [],
        city: "Manila",
        state: "Metro Manila",
        country: "Philippines",
      },
      // ── Foxer Personas (replacing hardcoded data/foxers.ts) ───────────────
      {
        email: "jasmine.reyes@foxers.ph",
        password: SEED_PASSWORD,
        name: "Jasmine Reyes",
        username: "jasmine_reyes",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "marco.santos@foxers.ph",
        password: SEED_PASSWORD,
        name: "Marco Santos",
        username: "marco_santos",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
      },
      {
        email: "sarah.lim@foxers.ph",
        password: SEED_PASSWORD,
        name: "Sarah Lim",
        username: "sarah_lim",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Cebu City",
        state: "Cebu",
        country: "Philippines",
      },
      // An approved Event Coordinator (api#608): the application, clearance
      // and specialty come from coordinator.seeder.
      {
        email: "coordinator@example.com",
        password: SEED_PASSWORD,
        name: "Coco Coordinator",
        username: "foxer_coordinator",
        systemRole: "user",
        roleType: ["providerFoxer"],
        city: "Davao City",
        state: "Davao del Sur",
        country: "Philippines",
      },
      // ── Bulk foxers for search/pagination testing ─────────────────────────
      ...generateBulkFoxers("ef", ["eventFoxer"], 16, SEED_PASSWORD),
      ...generateBulkFoxers("gf", ["providerFoxer"], 60, SEED_PASSWORD),
      ...generateBulkFoxers("sf", ["providerFoxer"], 60, SEED_PASSWORD),
    ];

    const seededUsers = [];

    for (const u of users) {
      const hashed = await hashPassword(u.password);

      const created = await prisma.user.upsert({
        where: { email: u.email },
        update: {
          name: u.name,
          username: u.username,
          password: hashed,
          systemRole: u.systemRole as any,
          roleType: u.roleType as any,
          city: (u as any).city,
          state: (u as any).state,
          country: (u as any).country,
          isEmailVerified: true,
        },
        create: {
          email: u.email,
          password: hashed,
          name: u.name,
          username: u.username,
          systemRole: u.systemRole as any,
          roleType: u.roleType as any,
          city: (u as any).city,
          state: (u as any).state,
          country: (u as any).country,
          isEmailVerified: true,
        },
      });

      // Upsert Better Auth credential Account record
      const existingAccount = await prisma.account.findFirst({
        where: { userId: created.id, providerId: "credential" },
      });
      if (existingAccount) {
        await prisma.account.update({
          where: { id: existingAccount.id },
          data: { password: hashed },
        });
      } else {
        await prisma.account.create({
          data: {
            userId: created.id,
            accountId: created.id,
            providerId: "credential",
            password: hashed,
          },
        });
      }

      console.log(
        `✓ ${created.email} — roles: [${u.roleType.join(", ") || u.systemRole}]`,
      );
      seededUsers.push(created);
    }

    console.log("✅ User seeding completed successfully!");
    return seededUsers;
  } catch (error) {
    console.error("❌ Error seeding users:", error);
    throw error;
  }
}
