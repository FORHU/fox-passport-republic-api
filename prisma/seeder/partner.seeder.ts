import {
  PrismaClient,
  VenueStatus,
  BillingRate,
  VenueCategory,
  AssetStatus,
  AssetCategory,
  AssetCondition,
} from "@prisma/client";
import { getVenueCoords } from "./city-coords";
import { hashPassword } from "../../src/utils/password";
import { seedPassword } from "./seed-safety";

const PARTNER_BIO =
  "Fox Partner hosts curated venues across Luzon, from Tagaytay hillside villas to Makati rooftops.";

export async function seedPartners(prisma: PrismaClient) {
  try {
    console.log("Starting partner seed...");

    const hashedPassword = await hashPassword(seedPassword());

    // ── Partner User (all four foxer roles) ──────────────────────────────────
    const partner = await prisma.user.upsert({
      where: { email: "partner@example.com" },
      update: {
        name: "Fox Partner",
        username: "fox_partner",
        password: hashedPassword,
        systemRole: "user" as any,
        roleType: ["venueFoxer", "eventFoxer", "providerFoxer"] as any,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        bio: PARTNER_BIO,
        isEmailVerified: true,
      },
      create: {
        email: "partner@example.com",
        password: hashedPassword,
        name: "Fox Partner",
        username: "fox_partner",
        systemRole: "user" as any,
        roleType: ["venueFoxer", "eventFoxer", "providerFoxer"] as any,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        bio: PARTNER_BIO,
        isEmailVerified: true,
        isSeed: true,
      },
    });

    // Better Auth signs in from the credential Account, not users.password:
    // without it this account could never log in (found on dev 2026-12-15).
    const credential = await prisma.account.findFirst({
      where: { userId: partner.id, providerId: "credential" },
      select: { id: true },
    });
    if (credential) {
      await prisma.account.update({
        where: { id: credential.id },
        data: { password: hashedPassword },
      });
    } else {
      await prisma.account.create({
        data: {
          userId: partner.id,
          accountId: partner.id,
          providerId: "credential",
          password: hashedPassword,
        },
      });
    }
    console.log(
      `✓ Partner user: ${partner.email} — roles: [venueFoxer, eventFoxer, providerFoxer]`,
    );

    // Also promote multirole user to include providerFoxer
    await prisma.user
      .update({
        where: { email: "multirole@example.com" },
        data: {
          roleType: ["eventFoxer", "venueFoxer", "providerFoxer"] as any,
        },
      })
      .catch(() => {
        // Silently skip if multirole user doesn't exist yet
      });

    // ── Partner-Owned Venues ──────────────────────────────────────────────────
    const venues = [
      {
        id: "seed-venue-partner-studio-makati",
        name: "Partner Creative Studio",
        description:
          "Modern intimate studio in Makati ideal for corporate workshops, pop-up shows, and product launches.",
        category: VenueCategory.indoor,
        capacity: 60,
        price: 14000,
        billingRate: BillingRate.daily,
        address: "Valero Street",
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        status: VenueStatus.available,
        spaceType: ["studio", "indoor"],
        amenities: ["air conditioning", "restrooms", "prep kitchen", "wifi"],
        techAv: ["4K projector", "PA system", "wireless mics", "streaming kit"],
        staffing: ["security"],
        policies: ["no smoking", "venue hours 8am-11pm"],
        stampIconUrl:
          "https://images.unsplash.com/photo-1579783900882-c0d3dad7b119?w=300&auto=format&fit=crop",
        ...getVenueCoords("Partner Creative Studio", "Makati"),
      },
      {
        id: "seed-venue-partner-garden-taguig",
        name: "Partner Garden Terrace",
        description:
          "Lush private garden terrace in BGC surrounded by curated tropical plants, perfect for intimate outdoor ceremonies.",
        category: VenueCategory.outdoor,
        capacity: 120,
        price: 22000,
        billingRate: BillingRate.daily,
        address: "5th Avenue, BGC",
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
        status: VenueStatus.available,
        spaceType: ["garden", "outdoor terrace"],
        amenities: [
          "restrooms",
          "catering shelter",
          "string lights",
          "parking",
        ],
        techAv: ["outdoor PA", "ambient lighting"],
        staffing: ["security", "groundskeeper"],
        policies: ["no confetti", "venue hours 8am-10pm"],
        stampIconUrl:
          "https://images.unsplash.com/photo-1544816155-12df9643f363?w=300&auto=format&fit=crop",
        ...getVenueCoords("Partner Garden Terrace", "Taguig"),
      },
      {
        id: "seed-venue-partner-rooftop-pasig",
        name: "Partner Sky Lounge",
        description:
          "Semi-enclosed rooftop lounge in Ortigas that opens to an observation deck with panoramic city views.",
        category: VenueCategory.mix,
        capacity: 100,
        price: 28000,
        billingRate: BillingRate.daily,
        address: "Ortigas Center",
        city: "Pasig",
        state: "Metro Manila",
        country: "Philippines",
        status: VenueStatus.available,
        spaceType: ["sky lounge", "rooftop deck"],
        amenities: [
          "bar counter",
          "air conditioning indoor",
          "restrooms",
          "elevator",
        ],
        techAv: ["club sound system", "LED wash lighting", "wireless mics"],
        staffing: ["security", "mixologist"],
        policies: ["no outside catering", "dress code enforced after 8pm"],
        stampIconUrl:
          "https://images.unsplash.com/photo-1563245372-f21724e3856d?w=300&auto=format&fit=crop",
        ...getVenueCoords("Partner Sky Lounge", "Pasig"),
      },
      {
        id: "seed-venue-partner-hall-qc",
        name: "Partner Function Hall QC",
        description:
          "Spacious banquet-style function hall in Quezon City with modular layout options for conferences and socials.",
        category: VenueCategory.indoor,
        capacity: 200,
        price: 32000,
        billingRate: BillingRate.daily,
        address: "Timog Avenue",
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
        status: VenueStatus.available,
        spaceType: ["function hall", "banquet"],
        amenities: ["air conditioning", "parking", "restrooms", "prep kitchen"],
        techAv: [
          "full AV system",
          "LED screen",
          "live stream setup",
          "wireless mics",
        ],
        staffing: ["security", "janitor"],
        policies: ["no outside food", "venue hours 7am-12am"],
        stampIconUrl:
          "https://images.unsplash.com/photo-1519741497674-611481863552?w=300&auto=format&fit=crop",
        ...getVenueCoords("Partner Function Hall QC", "Quezon City"),
      },
      {
        id: "seed-venue-partner-villa-tagaytay",
        name: "Partner Tagaytay Villa",
        description:
          "Scenic hillside villa overlooking Taal Lake, combining a cozy indoor sala with a wide garden lawn area.",
        category: VenueCategory.mix,
        capacity: 150,
        price: 40000,
        billingRate: BillingRate.daily,
        address: "Km 55 Aguinaldo Highway",
        city: "Tagaytay",
        state: "Cavite",
        country: "Philippines",
        status: VenueStatus.available,
        spaceType: ["villa", "garden lawn", "indoor sala"],
        amenities: ["parking", "restrooms", "catering kitchen", "bridal suite"],
        techAv: ["sound system", "projector", "ambient lighting"],
        staffing: ["security", "event coordinator"],
        policies: ["no confetti", "venue hours 8am-10pm"],
        stampIconUrl:
          "https://images.unsplash.com/photo-1512917774080-9991f1c4c750?w=300&auto=format&fit=crop",
        ...getVenueCoords("Partner Tagaytay Villa", "Tagaytay"),
      },
    ];

    for (const v of venues) {
      await prisma.venue.upsert({
        where: { id: v.id },
        update: { ...v, mayorId: partner.id },
        create: { ...v, mayorId: partner.id },
      });
      console.log(`✓ Seeded partner venue: ${v.name}`);
    }

    // ── Venue Images ───────────────────────────────────────────────────────────
    const venueImages = [
      {
        id: "img-partner-venue-studio",
        url: "https://images.unsplash.com/photo-1497366754035-f200968a6e72?w=800&auto=format&fit=crop",
        name: "studio.jpg",
        venueId: "seed-venue-partner-studio-makati",
      },
      {
        id: "img-partner-venue-garden",
        url: "https://images.unsplash.com/photo-1558618666-fcd25c85cd64?w=800&auto=format&fit=crop",
        name: "garden.jpg",
        venueId: "seed-venue-partner-garden-taguig",
      },
      {
        id: "img-partner-venue-rooftop",
        url: "https://images.unsplash.com/photo-1533174072545-7a4b6ad7a6c3?w=800&auto=format&fit=crop",
        name: "rooftop.jpg",
        venueId: "seed-venue-partner-rooftop-pasig",
      },
      {
        id: "img-partner-venue-hall",
        url: "https://images.unsplash.com/photo-1519167758481-83f550bb49b3?w=800&auto=format&fit=crop",
        name: "hall.jpg",
        venueId: "seed-venue-partner-hall-qc",
      },
      {
        id: "img-partner-venue-villa",
        url: "https://images.unsplash.com/photo-1499916078039-922301b0eb9b?w=800&auto=format&fit=crop",
        name: "villa.jpg",
        venueId: "seed-venue-partner-villa-tagaytay",
      },
    ];

    for (const img of venueImages) {
      await prisma.file.upsert({
        where: { id: img.id },
        update: { url: img.url },
        create: {
          id: img.id,
          name: img.name,
          type: "image/jpeg",
          url: img.url,
          venueId: img.venueId,
        },
      });
    }
    console.log(`✓ Seeded ${venueImages.length} partner venue images`);

    // ── Partner-Owned Assets (Gear + Inventory) ───────────────────────────────
    const assets = [
      // ── Equipment / Tech & AV ────────────────────────────────────
      {
        id: "seed-partner-asset-projector-4k",
        category: AssetCategory.equipment,
        name: "Partner 4K Event Projector",
        description:
          "Ultra-bright 4K laser projector, 6000 lumens — ideal for large indoor screens and daylight presentations.",
        quantity: 2,
        price: 20000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.new,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner 4K Event Projector", "Makati"),
      },
      {
        id: "seed-partner-asset-led-screen",
        category: AssetCategory.equipment,
        name: "Partner 80-Inch LED Display",
        description:
          "Commercial-grade 4K LED panel with HDMI/USB-C inputs for sponsor slides and digital signage.",
        quantity: 2,
        price: 14000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner 80-Inch LED Display", "Makati"),
      },
      {
        id: "seed-partner-asset-stage-lighting",
        category: AssetCategory.equipment,
        name: "Partner Stage Lighting Rig",
        description:
          "DMX-controlled truss with 4 moving heads, 6 LED pars, and a wireless controller — plug-and-play.",
        quantity: 1,
        price: 38000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Stage Lighting Rig", "Taguig"),
      },
      {
        id: "seed-partner-asset-streaming-rig",
        category: AssetCategory.equipment,
        name: "Partner Live Streaming Rig",
        description:
          "All-in-one hybrid event streaming kit: PTZ camera, capture card, video switcher, and encoding laptop.",
        quantity: 1,
        price: 32000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.new,
        status: AssetStatus.available,
        city: "Pasig",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Live Streaming Rig", "Pasig"),
      },
      {
        id: "seed-partner-asset-photo-booth",
        category: AssetCategory.equipment,
        name: "Partner Selfie Photo Booth",
        description:
          "Open-air photo booth with DSLR, ring light, instant printer, and branded overlay software.",
        quantity: 1,
        price: 15000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.new,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Selfie Photo Booth", "Makati"),
      },
      // ── Sound System ──────────────────────────────────────────────
      {
        id: "seed-partner-asset-pa-system",
        category: AssetCategory.sound_system,
        name: "Partner Portable PA System",
        description:
          "2x 15-inch powered tops + 1x 18-inch subwoofer. Covers up to 150 guests with crystal-clear sound.",
        quantity: 1,
        price: 22000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Portable PA System", "Makati"),
      },
      {
        id: "seed-partner-asset-wireless-mics",
        category: AssetCategory.sound_system,
        name: "Partner Wireless Mic Set (4-channel)",
        description:
          "UHF 4-channel wireless microphone system — 2 handhelds + 2 lavaliers with clear 80m range.",
        quantity: 2,
        price: 11000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Wireless Mic Set (4-channel)", "Taguig"),
      },
      // ── Furniture / Inventory ─────────────────────────────────────
      {
        id: "seed-partner-asset-banquet-tables",
        category: AssetCategory.furnitures,
        name: "Partner Banquet Tables (Set of 10)",
        description:
          "Heavy-duty 10-seater round folding tables with fitted white skirting. Perfect for banquet layouts.",
        quantity: 10,
        price: 18000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Banquet Tables (Set of 10)", "Quezon City"),
      },
      {
        id: "seed-partner-asset-chairs-100",
        category: AssetCategory.furnitures,
        name: "Partner Chiavari Chairs (100 pcs)",
        description:
          "Gold chiavari chairs with ivory cushions — elegant and stackable for any ballroom or garden event.",
        quantity: 100,
        price: 40000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Chiavari Chairs (100 pcs)", "Quezon City"),
      },
      {
        id: "seed-partner-asset-cocktail-tables",
        category: AssetCategory.furnitures,
        name: "Partner Cocktail Bar Tables",
        description:
          "Set of 8 high-top wooden bar tables for cocktail hours and networking setups.",
        quantity: 8,
        price: 12000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Cocktail Bar Tables", "Taguig"),
      },
      // ── Decorations / Inventory ───────────────────────────────────
      {
        id: "seed-partner-asset-backdrop-stand",
        category: AssetCategory.decorations,
        name: "Partner Backdrop Stand Kit",
        description:
          "Adjustable metal pipe-and-drape system (3m x 2.5m) with sheer fabric panels and fairy light overlay.",
        quantity: 3,
        price: 14000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Backdrop Stand Kit", "Makati"),
      },
      {
        id: "seed-partner-asset-fairy-lights",
        category: AssetCategory.decorations,
        name: "Partner Warm Fairy Light Set",
        description:
          "Set of 20 warm-white LED fairy light strands (5m each) with timer remotes for ambient décor.",
        quantity: 5,
        price: 10000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.new,
        status: AssetStatus.available,
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Warm Fairy Light Set", "Quezon City"),
      },
      // ── Other ─────────────────────────────────────────────────────
      {
        id: "seed-partner-asset-cold-spark",
        category: AssetCategory.other,
        name: "Partner Cold Spark Machine (Pair)",
        description:
          "Indoor-safe cold spark pyrotechnic fountains — 2-unit set with wireless remote control.",
        quantity: 1,
        price: 20000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.new,
        status: AssetStatus.available,
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Cold Spark Machine (Pair)", "Makati"),
      },
      {
        id: "seed-partner-asset-generator",
        category: AssetCategory.other,
        name: "Partner Backup Generator 3kVA",
        description:
          "Silent inverter generator delivering stable clean power for AV-sensitive equipment and lighting rigs.",
        quantity: 1,
        price: 18000,
        currency: "PHP",
        billingRate: BillingRate.daily,
        condition: AssetCondition.good,
        status: AssetStatus.available,
        city: "Pasig",
        state: "Metro Manila",
        country: "Philippines",
        ...getVenueCoords("Partner Backup Generator 3kVA", "Pasig"),
      },
    ];

    for (const a of assets) {
      await prisma.asset.upsert({
        where: { id: a.id },
        update: { ...a, ownerId: partner.id },
        create: { ...a, ownerId: partner.id },
      });
      console.log(`✓ Seeded partner asset: ${a.name}`);
    }

    // ── Asset Images ──────────────────────────────────────────────────────────
    const assetImages = [
      {
        id: "img-partner-projector",
        url: "https://images.unsplash.com/photo-1478720568477-152d9b164e26?w=800&auto=format&fit=crop",
        name: "projector.jpg",
        assetId: "seed-partner-asset-projector-4k",
      },
      {
        id: "img-partner-led-screen",
        url: "https://images.unsplash.com/photo-1557804506-669a67965ba0?w=800&auto=format&fit=crop",
        name: "led-screen.jpg",
        assetId: "seed-partner-asset-led-screen",
      },
      {
        id: "img-partner-stage-lighting",
        url: "https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=800&auto=format&fit=crop",
        name: "lighting.jpg",
        assetId: "seed-partner-asset-stage-lighting",
      },
      {
        id: "img-partner-streaming-rig",
        url: "https://images.unsplash.com/photo-1505236858219-8359eb29e329?w=800&auto=format&fit=crop",
        name: "streaming.jpg",
        assetId: "seed-partner-asset-streaming-rig",
      },
      {
        id: "img-partner-photo-booth",
        url: "https://images.unsplash.com/photo-1589156280159-27698a70f29e?w=800&auto=format&fit=crop",
        name: "photobooth.jpg",
        assetId: "seed-partner-asset-photo-booth",
      },
      {
        id: "img-partner-pa-system",
        url: "https://images.unsplash.com/photo-1545128485-c400e7702796?w=800&auto=format&fit=crop",
        name: "pa-system.jpg",
        assetId: "seed-partner-asset-pa-system",
      },
      {
        id: "img-partner-wireless-mics",
        url: "https://images.unsplash.com/photo-1551698618-1dfe5d97d256?w=800&auto=format&fit=crop",
        name: "mics.jpg",
        assetId: "seed-partner-asset-wireless-mics",
      },
      {
        id: "img-partner-banquet-tables",
        url: "https://images.unsplash.com/photo-1528605248644-14dd04022da1?w=800&auto=format&fit=crop",
        name: "tables.jpg",
        assetId: "seed-partner-asset-banquet-tables",
      },
      {
        id: "img-partner-chairs",
        url: "https://images.unsplash.com/photo-1511795409834-ef04bbd61622?w=800&auto=format&fit=crop",
        name: "chairs.jpg",
        assetId: "seed-partner-asset-chairs-100",
      },
      {
        id: "img-partner-cocktail-tables",
        url: "https://images.unsplash.com/photo-1530103862676-de8c9debad1d?w=800&auto=format&fit=crop",
        name: "cocktail.jpg",
        assetId: "seed-partner-asset-cocktail-tables",
      },
      {
        id: "img-partner-backdrop",
        url: "https://images.unsplash.com/photo-1523438885200-e635ba2c371e?w=800&auto=format&fit=crop",
        name: "backdrop.jpg",
        assetId: "seed-partner-asset-backdrop-stand",
      },
      {
        id: "img-partner-fairy-lights",
        url: "https://images.unsplash.com/photo-1517457373958-b7bdd4587205?w=800&auto=format&fit=crop",
        name: "fairylights.jpg",
        assetId: "seed-partner-asset-fairy-lights",
      },
      {
        id: "img-partner-cold-spark",
        url: "https://images.unsplash.com/photo-1516873240891-4bf014598ab4?w=800&auto=format&fit=crop",
        name: "sparks.jpg",
        assetId: "seed-partner-asset-cold-spark",
      },
      {
        id: "img-partner-generator",
        url: "https://images.unsplash.com/photo-1504805572947-34fad45aed93?w=800&auto=format&fit=crop",
        name: "generator.jpg",
        assetId: "seed-partner-asset-generator",
      },
    ];

    for (const img of assetImages) {
      await prisma.file.upsert({
        where: { id: img.id },
        update: { url: img.url },
        create: {
          id: img.id,
          name: img.name,
          type: "image/jpeg",
          url: img.url,
          assetId: img.assetId,
        },
      });
    }
    console.log(`✓ Seeded ${assetImages.length} partner asset images`);

    // ── Seed Partner Equipment Inventory Hubs ──────────────────────────────
    const sampleInvestments = [
      {
        id: "seed-inv-chiavari-chairs",
        partnerId: partner.id,
        type: "physical_inventory" as const,
        title: "500 Gold Chiavari Banquet Chairs",
        description:
          "High-grade stackable Chiavari chairs with white cushions. Stored in central Makati logistics warehouse ready for rapid dispatch to partner venues.",
        inventoryCategory: "furniture_seating" as const,
        quantityTotal: 500,
        quantityAvailable: 500,
        itemCondition: "mint",
        monetaryValue: 250000,
        usageTerms: "Free for verified partner venues",
        dailyRentalRate: 50,
        address: "Buendia Logistics Park, Sen. Gil Puyat Ave",
        city: "Makati",
        state: "Metro Manila",
        country: "Philippines",
        lat: 14.5547,
        lng: 121.0244,
        deliveryRadiusKm: 30,
        transportPolicy: "partner_delivers_free" as const,
        mediaUrls: [
          "https://images.unsplash.com/photo-1519167758481-83f550bb49b3?w=800&auto=format&fit=crop",
        ],
      },
      {
        id: "seed-inv-stage-lighting",
        partnerId: partner.id,
        type: "physical_inventory" as const,
        title: "Concert Truss & Beam Moving Head Spotlights",
        description:
          "Professional 12m modular stage truss with 16x DMX moving heads and atmospheric haze machine. Perfect for live performances and brand launches.",
        inventoryCategory: "lighting_rigging" as const,
        quantityTotal: 16,
        quantityAvailable: 16,
        itemCondition: "mint",
        monetaryValue: 350000,
        usageTerms: "Subsidized partner venue rate with AV technician",
        dailyRentalRate: 8000,
        address: "BGC Depot, 32nd St, Taguig",
        city: "Taguig",
        state: "Metro Manila",
        country: "Philippines",
        lat: 14.5492,
        lng: 121.0504,
        deliveryRadiusKm: 40,
        transportPolicy: "partner_delivers_free" as const,
        mediaUrls: [
          "https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?w=800&auto=format&fit=crop",
        ],
      },
      {
        id: "seed-inv-generator",
        partnerId: partner.id,
        type: "physical_inventory" as const,
        title: "65kVA Silent Diesel Generator Hub",
        description:
          "Heavy-duty mobile trailer generator with ultra-silent sound dampening enclosure and power distribution panels for outdoor concerts and festivals.",
        inventoryCategory: "power_climate" as const,
        quantityTotal: 4,
        quantityAvailable: 4,
        itemCondition: "heavy_duty",
        monetaryValue: 500000,
        usageTerms: "Emergency backup power pool for major events",
        dailyRentalRate: 15000,
        address: "North Triangle Industrial Depot",
        city: "Quezon City",
        state: "Metro Manila",
        country: "Philippines",
        lat: 14.6507,
        lng: 121.0487,
        deliveryRadiusKm: 50,
        transportPolicy: "partner_delivers_fee" as const,
        mediaUrls: [
          "https://images.unsplash.com/photo-1504805572947-34fad45aed93?w=800&auto=format&fit=crop",
        ],
      },
    ];

    for (const inv of sampleInvestments) {
      await prisma.partnerInvestment.upsert({
        where: { id: inv.id },
        update: {
          ...inv,
        },
        create: {
          ...inv,
        },
      });
    }
    console.log(`✓ Seeded ${sampleInvestments.length} partner inventory hubs`);

    console.log("✅ Partner seeding completed successfully!");
    return partner;
  } catch (error) {
    console.error("❌ Error seeding partners:", error);
    throw error;
  }
}
