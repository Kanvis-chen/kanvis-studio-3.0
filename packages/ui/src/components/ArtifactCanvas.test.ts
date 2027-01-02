import { describe, expect, it } from "vitest";

import { activeCaptionAtFrame, buildMotionTextPatch, extractMotionPrimaryText, isVideoAssetPotentiallyTransparent, resolvePreviewMediaUrl } from "./ArtifactCanvas";

describe("resolvePreviewMediaUrl", () => {
  it("resolves project media against the preview origin", () => {
    expect(resolvePreviewMediaUrl("http://127.0.0.1:4321/", "input-video.mp4"))
      .toBe("http://127.0.0.1:4321/input-video.mp4");
  });

  it("rejects cross-origin and non-http media", () => {
    expect(resolvePreviewMediaUrl("http://127.0.0.1:4321/", "http://example.com/audio.mp3")).toBe("");
    expect(resolvePreviewMediaUrl("http://127.0.0.1:4321/", "file:///secret.mp3")).toBe("");
  });
});

describe("activeCaptionAtFrame", () => {
  const captions = [
    { id: "caption-01", sceneId: "scene-01", startMs: 0, endMs: 4_000, text: "第一段" },
    { id: "caption-02", sceneId: "scene-01", startMs: 4_000, endMs: 7_800, text: "但真正让我决定继续做下去的不是播放量" },
  ];

  it("resolves the timed caption at the playhead instead of the caption band text", () => {
    expect(activeCaptionAtFrame(captions, 138, 30)?.id).toBe("caption-02");
    expect(activeCaptionAtFrame(captions, 138, 30)?.text).toBe("但真正让我决定继续做下去的不是播放量");
  });

  it("does not invent a caption in a timing gap", () => {
    expect(activeCaptionAtFrame(captions, 300, 30)).toBeUndefined();
  });
});

describe("motion-component inline text editing helpers", () => {
  it("extracts primary text from motionProps before falling back to layer.text", () => {
    expect(extractMotionPrimaryText({
      name: "开场标题",
      componentId: "TitleReveal",
      text: "旧文本",
      motionProps: { title: "WorkBuddy 电脑操控微信" },
    })).toBe("WorkBuddy 电脑操控微信");
  });

  it("builds a synchronized patch updating both motionProps primary key and layer.text", () => {
    const patch = buildMotionTextPatch(
      {
        kind: "motion-component",
        text: "旧标题",
        motionProps: { headline: "旧主标题", subtitle: "副标题" },
        allowedEdits: ["motionProps", "text", "x", "y"],
      },
      "新主标题",
    );
    expect(patch).toEqual({
      motionProps: { headline: "新主标题", subtitle: "副标题" },
      text: "新主标题",
    });
  });

  it("omits text when allowedEdits only permits motionProps", () => {
    const patch = buildMotionTextPatch(
      {
        kind: "motion-component",
        motionProps: { title: "原标题" },
        allowedEdits: ["motionProps"],
      },
      "改后标题",
    );
    expect(patch).toEqual({
      motionProps: { title: "改后标题" },
    });
  });
});

describe("isVideoAssetPotentiallyTransparent", () => {
  it("flags WebM / MOV / alpha / overlay assets so playback occlusion never hides underlay tracks", () => {
    expect(isVideoAssetPotentiallyTransparent({ relativePath: "assets/asset-brandoverlay-345fc5ff67d5.webm", name: "03_瑞士极简红黑_前景.webm", mimeType: "video/webm" })).toBe(true);
    expect(isVideoAssetPotentiallyTransparent({ relativePath: "assets/host.mov", name: "真人透明抠像.mov", mimeType: "video/quicktime" })).toBe(true);
  });

  it("treats standard opaque MP4 B-roll as non-transparent", () => {
    expect(isVideoAssetPotentiallyTransparent({ relativePath: "assets/asset-broll-519d922eb54e.mp4", name: "03_瑞士极简红黑_后景.mp4", mimeType: "video/mp4" })).toBe(false);
    expect(isVideoAssetPotentiallyTransparent(null)).toBe(false);
  });
});
