import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import FileSvc, {
  NOT_A_VIDEO,
  VIDEO_NOT_FOUND,
} from "../src/modules/file/file.service";
import AssetSvc from "../src/modules/asset/asset.service";
import ServiceSvc from "../src/modules/service/service.service";
import VenueSvc from "../src/modules/venue/venue.service";
import EventTemplateSvc from "../src/modules/event-template/event-template.service";

/**
 * A Venue, a Gear or Service listing and an event package each carry one
 * optional video beside their photos. Only the owner's own uploaded video may
 * be linked; null removes it; the photos (and so the cover) are untouched.
 */
describe("a listing's video", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let owner = "";
  let stranger = "";
  let video = "";
  let othersVideo = "";
  let photo = "";
  const made: {
    assets: string[];
    services: string[];
    venues: string[];
    templates: string[];
  } = { assets: [], services: [], venues: [], templates: [] };

  const user = (tag: string) =>
    prisma.user.create({
      data: {
        email: `listing-video-${tag}-${run}@test.com`,
        password: "hashedpassword",
        name: `Video ${tag}`,
      },
    });
  const file = (uploadedBy: string, type: string, name: string) =>
    prisma.file.create({
      data: { url: `https://cdn.test/${run}/${name}`, name, type, uploadedBy },
    });

  beforeAll(async () => {
    owner = (await user("owner")).id;
    stranger = (await user("stranger")).id;
    video = (await file(owner, "video/mp4", "tour.mp4")).id;
    othersVideo = (await file(stranger, "video/mp4", "theirs.mp4")).id;
    photo = (await file(owner, "image/webp", "cover.webp")).id;
  });

  afterAll(async () => {
    await prisma.asset.deleteMany({ where: { id: { in: made.assets } } });
    await prisma.service.deleteMany({ where: { id: { in: made.services } } });
    await prisma.venue.deleteMany({ where: { id: { in: made.venues } } });
    await prisma.eventTemplate.deleteMany({
      where: { id: { in: made.templates } },
    });
    await prisma.file.deleteMany({
      where: { uploadedBy: { in: [owner, stranger] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: [owner, stranger] } } });
  });

  describe("FileSvc.listingVideo", () => {
    it("leaves undefined and null as they are", async () => {
      await expect(FileSvc.listingVideo(owner, undefined)).resolves.toBe(
        undefined,
      );
      await expect(FileSvc.listingVideo(owner, null)).resolves.toBe(null);
    });

    it("takes the caller's own video", async () => {
      await expect(FileSvc.listingVideo(owner, video)).resolves.toBe(video);
    });

    it("refuses someone else's video, as if it were not there", async () => {
      await expect(FileSvc.listingVideo(owner, othersVideo)).rejects.toThrow(
        VIDEO_NOT_FOUND,
      );
    });

    it("refuses a file that is not there", async () => {
      await expect(
        FileSvc.listingVideo(owner, "00000000-0000-4000-8000-000000000000"),
      ).rejects.toThrow(VIDEO_NOT_FOUND);
    });

    it("refuses a photo", async () => {
      await expect(FileSvc.listingVideo(owner, photo)).rejects.toThrow(
        NOT_A_VIDEO,
      );
    });
  });

  it("a Gear listing keeps a video beside its cover photo, and drops it on null", async () => {
    const asset = await prisma.asset.create({
      data: {
        ownerId: owner,
        category: "sound_system",
        name: `Speaker ${run}`,
        description: "Loud",
        price: 100,
        billingRate: "daily",
        status: "draft",
        images: { connect: [{ id: photo }] },
      },
    });
    made.assets.push(asset.id);

    const withVideo = await AssetSvc.updateAsset(asset.id, owner, {
      videoFileId: video,
    });
    expect(withVideo.video).toEqual({ id: video, url: expect.any(String) });
    expect(withVideo.images.map((i) => i.id)).toEqual([photo]);

    const untouched = await AssetSvc.updateAsset(asset.id, owner, {
      name: `Speaker ${run} II`,
    });
    expect(untouched.video?.id).toBe(video);

    const cleared = await AssetSvc.updateAsset(asset.id, owner, {
      videoFileId: null,
    });
    expect(cleared.video).toBeNull();
  });

  it("a Service listing refuses another person's video", async () => {
    const service = await prisma.service.create({
      data: {
        ownerId: owner,
        category: "photography",
        name: `Portraits ${run}`,
        description: "Faces",
        price: 100,
        billingRate: "daily",
        status: "draft",
      },
    });
    made.services.push(service.id);

    await expect(
      ServiceSvc.updateService(service.id, owner, { videoFileId: othersVideo }),
    ).rejects.toThrow(VIDEO_NOT_FOUND);

    const saved = await ServiceSvc.updateService(service.id, owner, {
      videoFileId: video,
    });
    expect(saved.video?.id).toBe(video);
  });

  it("a Venue takes its Mayor's video", async () => {
    const venue = await prisma.venue.create({
      data: {
        mayorId: owner,
        category: "indoor",
        name: `Video Hall ${run}`,
        description: "A hall",
        capacity: 100,
        price: 1000,
        billingRate: "daily",
        address: "1 Test Street",
        city: "Manila",
        country: "Philippines",
        status: "draft",
      },
    });
    made.venues.push(venue.id);

    const saved = await VenueSvc.updateVenue({
      id: venue.id,
      requesterId: owner,
      data: { videoFileId: video },
    });
    expect(saved.video?.id).toBe(video);
  });

  it("an event package is created with its video and refuses a photo as one", async () => {
    const template = await EventTemplateSvc.createTemplate({
      ownerId: owner,
      name: `Video Night ${run}`,
      category: "social",
      videoFileId: video,
    });
    made.templates.push(template.id);
    expect(template.video?.id).toBe(video);

    await expect(
      EventTemplateSvc.updateTemplate({
        id: template.id,
        ownerId: owner,
        data: { videoFileId: photo },
      }),
    ).rejects.toThrow(NOT_A_VIDEO);
  });
});
