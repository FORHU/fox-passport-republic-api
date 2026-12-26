import { BillingRate, VenueCategory } from "@prisma/client";
import { CITY_COORDS } from "./city-coords";

/**
 * Names, places and times for the bulk seed rows, so a freshly seeded
 * database reads like people made it (api#892). Nothing here is random: the
 * same index gives the same row, so a reseed updates rows rather than adding.
 */

const NCR = new Set([
  "Manila",
  "Taguig",
  "Pasig",
  "Quezon City",
  "Pasay",
  "Makati",
  "Mandaluyong",
  "Marikina",
  "San Juan",
]);

const PROVINCE: Record<string, string> = {
  "Cebu City": "Cebu",
  Tagaytay: "Cavite",
  "Baguio City": "Benguet",
  "Angeles City": "Pampanga",
  Tanauan: "Batangas",
  Antipolo: "Rizal",
  Angono: "Rizal",
  Lian: "Batangas",
  "San Fernando": "Pampanga",
  Malolos: "Bulacan",
  Silang: "Cavite",
  Dasmariñas: "Cavite",
  "San Miguel": "Bulacan",
  Boracay: "Aklan",
  "General Luna": "Surigao del Norte",
  "Davao City": "Davao del Sur",
  "El Nido": "Palawan",
  "Puerto Princesa": "Palawan",
  Aparri: "Cagayan",
  Panglao: "Bohol",
  Nasugbu: "Batangas",
  Iba: "Zambales",
  Pagudpud: "Ilocos Norte",
};

export const provinceOf = (city: string) =>
  NCR.has(city) ? "Metro Manila" : (PROVINCE[city] ?? city);

const COASTAL = new Set([
  "Boracay",
  "General Luna",
  "El Nido",
  "Puerto Princesa",
  "Panglao",
  "Nasugbu",
  "Iba",
  "Pagudpud",
  "Aparri",
  "Cebu City",
  "Davao City",
]);
const HIGHLAND = new Set(["Baguio City", "Tagaytay", "Antipolo"]);

interface VenueStyle {
  name: string;
  category: VenueCategory;
  description: (city: string) => string;
  spaceType: string[];
  amenities: string[];
  techAv: string[];
  staffing: string[];
  policies: string[];
  capacity: number;
  price: number;
  billingRate: BillingRate;
}

const style = (s: VenueStyle) => s;

const URBAN: VenueStyle[] = [
  style({
    name: "Function Hall",
    category: VenueCategory.indoor,
    description: (c) =>
      `An air-conditioned function hall in ${c} with a stage, a pantry and a drop-off lane at the door.`,
    spaceType: ["function hall", "banquet room"],
    amenities: ["air conditioning", "parking", "restrooms", "pantry"],
    techAv: ["stage lighting", "sound system", "projector"],
    staffing: ["floor manager", "security"],
    policies: ["no smoking indoors", "sound check ends at 10 PM"],
    capacity: 250,
    price: 35000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Rooftop Lounge",
    category: VenueCategory.outdoor,
    description: (c) =>
      `A rooftop lounge above ${c}, open to the evening breeze, with a bar counter and city views.`,
    spaceType: ["rooftop", "lounge"],
    amenities: ["bar counter", "lounge seating", "elevator access"],
    techAv: ["speakers", "string lights"],
    staffing: ["bartender on request", "security"],
    policies: ["music stops at 11 PM", "rain plan: covered half of the deck"],
    capacity: 90,
    price: 30000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Loft Studio",
    category: VenueCategory.indoor,
    description: (c) =>
      `A bright loft studio in ${c} with tall windows, an open floor and a small kitchen. Good for launches and intimate parties.`,
    spaceType: ["loft", "studio"],
    amenities: ["natural light", "kitchenette", "wifi", "restrooms"],
    techAv: ["projector", "wireless microphones"],
    staffing: ["host on site"],
    policies: ["no confetti", "food from outside caterers is welcome"],
    capacity: 80,
    price: 18000,
    billingRate: BillingRate.hourly,
  }),
  style({
    name: "Garden Pavilion",
    category: VenueCategory.garden,
    description: (c) =>
      `A garden pavilion in ${c} with a lawn, fairy lights and a covered stage. Receptions and birthdays fit well.`,
    spaceType: ["garden", "pavilion"],
    amenities: ["lawn", "covered stage", "parking", "restrooms"],
    techAv: ["fairy lights", "sound system"],
    staffing: ["grounds crew", "security"],
    policies: ["no fireworks", "setup from 8 AM"],
    capacity: 180,
    price: 28000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Heritage House",
    category: VenueCategory.other,
    description: (c) =>
      `A restored ancestral house in ${c} with capiz windows, a wide sala and a stone courtyard.`,
    spaceType: ["heritage house", "courtyard"],
    amenities: ["courtyard", "antique furniture", "restrooms"],
    techAv: ["soft lighting"],
    staffing: ["caretaker", "security"],
    policies: ["no open flame", "handle antiques with care"],
    capacity: 70,
    price: 22000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Convention Hall",
    category: VenueCategory.indoor,
    description: (c) =>
      `A large convention hall in ${c} with a loading bay, breakout rooms and room for exhibit booths.`,
    spaceType: ["convention hall", "exhibit floor"],
    amenities: ["loading bay", "breakout rooms", "air conditioning", "parking"],
    techAv: ["stage", "LED wall", "line array speakers"],
    staffing: ["event manager", "security", "technicians"],
    policies: ["load-in by appointment", "no smoking indoors"],
    capacity: 600,
    price: 90000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Courtyard Events Place",
    category: VenueCategory.mix,
    description: (c) =>
      `A courtyard and a hall side by side in ${c}, so a program can start indoors and move out for dinner.`,
    spaceType: ["courtyard", "hall"],
    amenities: ["courtyard", "air-conditioned hall", "parking", "restrooms"],
    techAv: ["sound system", "string lights"],
    staffing: ["floor manager", "security"],
    policies: ["music indoors after 10 PM", "no smoking indoors"],
    capacity: 200,
    price: 32000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Banquet Place",
    category: VenueCategory.hotel,
    description: (c) =>
      `A banquet room in ${c} with round-table seating, a buffet line and an in-house catering team.`,
    spaceType: ["banquet room"],
    amenities: ["in-house catering", "buffet line", "parking", "restrooms"],
    techAv: ["projector", "wireless microphones"],
    staffing: ["banquet captain", "waiters", "security"],
    policies: ["outside caterers pay a corkage fee"],
    capacity: 300,
    price: 45000,
    billingRate: BillingRate.daily,
  }),
];

const COAST: VenueStyle[] = [
  style({
    name: "Beachfront Deck",
    category: VenueCategory.beach_resort,
    description: (c) =>
      `A wooden deck on the sand in ${c}, with sunset views, bonfire space and a sandbar at low tide.`,
    spaceType: ["beach deck", "sand lawn"],
    amenities: ["beach access", "changing rooms", "restrooms", "parking"],
    techAv: ["weatherproof speakers", "string lights"],
    staffing: ["lifeguard", "resort staff"],
    policies: ["no glass near the water", "quiet hours after 11 PM"],
    capacity: 120,
    price: 40000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Seaside Function Hall",
    category: VenueCategory.beach_resort,
    description: (c) =>
      `An open-sided function hall by the water in ${c}, with a stage, a buffet area and room for a beach wedding.`,
    spaceType: ["function hall", "seaside"],
    amenities: ["stage", "buffet area", "restrooms", "parking"],
    techAv: ["sound system", "stage lights"],
    staffing: ["resort staff", "security"],
    policies: ["rain plan: roll-down side curtains"],
    capacity: 220,
    price: 50000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Resort Pavilion",
    category: VenueCategory.beach_resort,
    description: (c) =>
      `A pavilion inside a small resort in ${c}, with a pool, rooms for the family and a kitchen for the caterer.`,
    spaceType: ["pavilion", "pool area"],
    amenities: ["pool", "overnight rooms", "kitchen", "parking"],
    techAv: ["sound system"],
    staffing: ["resort staff"],
    policies: ["pool closes at 10 PM", "overnight guests pay per room"],
    capacity: 150,
    price: 38000,
    billingRate: BillingRate.daily,
  }),
];

const HIGHLANDS: VenueStyle[] = [
  style({
    name: "Pine Garden Lodge",
    category: VenueCategory.garden,
    description: (c) =>
      `A lodge among the pines in ${c}, with a fire pit, a garden aisle and a cool evening air.`,
    spaceType: ["garden", "lodge"],
    amenities: ["fire pit", "garden aisle", "parking", "restrooms"],
    techAv: ["fairy lights", "speakers"],
    staffing: ["lodge staff", "security"],
    policies: ["fire pit closes at 11 PM"],
    capacity: 100,
    price: 26000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Highland Garden Hall",
    category: VenueCategory.mix,
    description: (c) =>
      `A hall with a glass wall onto a flower garden in ${c}. Weddings and reunions are its most common bookings.`,
    spaceType: ["hall", "flower garden"],
    amenities: ["glass wall", "flower garden", "parking", "restrooms"],
    techAv: ["sound system", "stage lights"],
    staffing: ["floor manager", "security"],
    policies: ["no confetti in the garden"],
    capacity: 160,
    price: 34000,
    billingRate: BillingRate.daily,
  }),
  style({
    name: "Hillside Pavilion",
    category: VenueCategory.outdoor,
    description: (c) =>
      `An open pavilion on a hillside in ${c}, looking over the valley. Bring a jacket for the evening.`,
    spaceType: ["pavilion", "hillside"],
    amenities: ["valley view", "parking", "restrooms"],
    techAv: ["weatherproof speakers", "string lights"],
    staffing: ["caretaker"],
    policies: ["music stops at 10 PM"],
    capacity: 120,
    price: 24000,
    billingRate: BillingRate.daily,
  }),
];

const STREETS = [
  "Rizal Avenue",
  "Mabini Street",
  "Bonifacio Street",
  "Del Pilar Street",
  "Luna Street",
  "Quezon Avenue",
  "Aguinaldo Highway",
  "Katipunan Road",
  "Roxas Boulevard",
  "Jacinto Street",
];

/** The `i`-th bulk venue in `city`; `used` keeps every name different. */
export function bulkVenue(i: number, city: string, used: Set<string>) {
  const group = COASTAL.has(city)
    ? COAST
    : HIGHLAND.has(city)
      ? HIGHLANDS
      : URBAN;
  // Another style of the same place before a numeral: "Manila Rooftop Lounge",
  // not "Manila Function Hall II".
  let s = group[i % group.length];
  let name = `${city} ${s.name}`;
  for (let k = 1; used.has(name) && k < group.length; k++) {
    s = group[(i + k) % group.length];
    name = `${city} ${s.name}`;
  }
  for (let n = 2; used.has(name); n++) name = `${city} ${s.name} ${n}`;
  used.add(name);
  // A little spread, so two venues of one style don't read as copies.
  const bump = 1 + ((i * 7) % 5) / 10;
  return {
    name,
    description: s.description(city),
    category: s.category,
    capacity: Math.round((s.capacity * bump) / 10) * 10,
    price: Math.round((s.price * bump) / 500) * 500,
    billingRate: s.billingRate,
    address: `${10 + ((i * 17) % 190)} ${STREETS[i % STREETS.length]}, ${city}`,
    city,
    state: provinceOf(city),
    spaceType: s.spaceType,
    amenities: s.amenities,
    techAv: s.techAv,
    staffing: s.staffing,
    policies: s.policies,
  };
}

const COMPANIES = [
  "Pioneer",
  "Bayanihan",
  "Luzon Digital",
  "Pacific Ridge",
  "Northgate",
  "Sampaguita Foods",
  "Harbor Point",
  "Kalayaan Logistics",
  "Mabuhay Insurance",
  "Cordillera Coffee",
];
const SURNAMES = [
  "Santos",
  "Reyes",
  "Cruz",
  "Garcia",
  "Mendoza",
  "Torres",
  "Ramos",
  "Dela Cruz",
  "Flores",
  "Bautista",
];
const CORPORATE = [
  "Quarterly Town Hall",
  "Sales Kickoff",
  "Product Launch Mixer",
  "Leadership Offsite",
  "Stockholders' Meeting",
  "Customer Appreciation Night",
  "Team Building Day",
  "Year-End Awards Night",
  "Startup Pitch Night",
  "Industry Summit",
  "Training Workshop",
  "Client Dinner",
  "Recruitment Fair",
  "Company Anniversary",
  "Partners' Forum",
  "Wellness Day",
  "Hackathon Finals",
  "Board Retreat",
  "Trade Expo Preview",
  "Recognition Lunch",
  "Brand Activation",
  "Investor Briefing",
  "Safety Summit",
  "Innovation Showcase",
  "Regional Conference",
];
const SOCIAL = [
  "Garden Birthday Party",
  "Debut Night",
  "Wedding Reception",
  "Christening Celebration",
  "Family Reunion",
  "Despedida Party",
  "Bridal Shower",
  "Engagement Dinner",
  "Block Party",
  "Alumni Homecoming",
  "Surprise 50th Birthday",
  "Baby Shower",
  "Anniversary Dinner",
  "Fiesta Gathering",
  "Graduation Party",
  "Housewarming",
  "Pool Party",
  "Karaoke Night",
  "Barkada Weekend",
  "Kids' Birthday Carnival",
  "Reunion Lunch",
  "Despedida de Soltera",
  "Thanksgiving Dinner",
  "Holiday Party",
  "Cocktail Night",
];

/** The name and description of the `i`-th bulk event (even: corporate, odd: social). */
export function bulkEventText(i: number, city: string, guests: number) {
  const corporate = i % 2 === 0;
  const n = Math.floor(i / 2);
  if (corporate) {
    const title = CORPORATE[n % CORPORATE.length];
    const company = COMPANIES[n % COMPANIES.length];
    return {
      name: `${company} ${title}`,
      description: `${title} for ${guests} guests in ${city}: a short program, a sit-down meal and time to meet.`,
    };
  }
  const title = SOCIAL[n % SOCIAL.length];
  return {
    name: `${SURNAMES[n % SURNAMES.length]} ${title}`,
    description: `A ${title.toLowerCase()} for ${guests} guests in ${city}, with food, music and games.`,
  };
}

const HOURS_PH = [10, 14, 17, 18, 19];

/**
 * When the `i`-th bulk event starts, spread around `now`: about a third are
 * over, one in ten is on now, the rest come in the next six weeks, so Home and
 * Search have things to join on any seed day. Evenings, Manila time.
 */
export function bulkEventTimes(i: number, now: Date, durationHours: number) {
  const slot = i % 10;
  if (slot === 3) {
    const startAt = new Date(now.getTime() - 2 * 3600000);
    return {
      phase: "ongoing" as const,
      startAt,
      endAt: new Date(startAt.getTime() + 8 * 3600000),
    };
  }
  const phase = slot < 3 ? ("past" as const) : ("future" as const);
  const days = phase === "past" ? -(2 + ((i * 3) % 55)) : 1 + ((i * 2) % 42);
  const day0 = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const startMs =
    day0 + days * 86400000 + (HOURS_PH[i % HOURS_PH.length] - 8) * 3600000;
  const startAt = new Date(startMs);
  return {
    phase,
    startAt,
    endAt: new Date(startMs + durationHours * 3600000),
  };
}

/**
 * The id the venue seeder gives the `i`-th bulk venue (`seed-venue-` and its
 * name), for the seeds that point at one: the bulk events' venue lines
 * (event-venues.ts) must name a venue that exists.
 */
export function bulkVenueId(i: number) {
  const cities = Object.keys(CITY_COORDS);
  const used = new Set<string>();
  let name = "";
  for (let k = 0; k <= i; k++) {
    name = bulkVenue(k, cities[k % cities.length], used).name;
  }
  return `seed-venue-${name.trim().toLowerCase().replace(/\s+/g, "-")}`;
}

/** The bulk venue in each city that carries the bulk events. */
export const BULK_EVENT_VENUE_INDEX: Record<string, number> = {
  Manila: 32,
  Taguig: 33,
};
