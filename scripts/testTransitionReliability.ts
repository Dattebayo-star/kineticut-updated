import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ClipItem, StructuredTransitionBlueprint } from '../src/types';
import {
  compileDeterministicKeyframes,
  specToStructuredBlueprint,
  validateAndNormalizeBlueprint,
} from '../src/utils/transitionBlueprint';
import { buildBlueprintTransition } from '../src/utils/transitionKeyframes';
import { analyzeAndGenerateTransition } from '../src/server/aiTransitionIntelligence';
import { analyzeReferenceTransitionVideo } from '../src/server/referenceTransitionAnalyzer';
import {
  buildBlueprintExportParams,
  evaluateRenderedTransition,
  executeAndVerifyTransition,
  mapBlueprintToFfmpegXfade,
  renderLowResTransitionPreview,
} from '../src/server/transitionExecutionEngine';
import {
  deleteTransitionRecipe,
  saveApprovedTransitionRecipe,
} from '../src/server/transitionRecipeStore';

const ROOT = process.cwd();
const ASSETS = path.join(ROOT, 'public', 'assets', 'aistudio');
const VID_A = path.join(ASSETS, 'Itachi_Uchiha_-_Naruto_Shippuden_1c2f9689.mp4');
const VID_B = path.join(ASSETS, 'Sasuke_-_Naruto_Shippuden__1__255372e6.mp4');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kc_tr_accept_'));

function makeClip(id: string, mediaId: string, label: string, start: number, end: number): ClipItem {
  return {
    id,
    mediaId,
    label,
    sourceStart: start,
    sourceEnd: end,
    speed: 1,
    transitionIn: 'cut',
    transitionDuration: 0.2,
    shake: 0,
    brightnessLift: 0,
    phase: 'drop',
  };
}

function synthVideo(outPath: string, filter: string, durSec = 2.0) {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      filter,
      '-t',
      durSec.toFixed(2),
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      outPath,
    ],
    { stdio: 'pipe' }
  );
}

async function runAll() {
  const results: Array<{ num: number; name: string; detail: string }> = [];
  const clipA = makeClip('cA', 'mA', 'Itachi Clash', 1.0, 3.2);
  const clipB = makeClip('cB', 'mB', 'Sasuke Strike', 1.0, 3.2);
  const mediaA = { id: 'mA', name: 'Itachi', displayName: 'Itachi', type: 'video' as const, filePath: VID_A, duration: 10 };
  const mediaB = { id: 'mB', name: 'Sasuke', displayName: 'Sasuke', type: 'video' as const, filePath: VID_B, duration: 10 };

  try {
    // ------------------------------------------------------------------
    // TEST 1: Reproducibility (identical hash & compiled frames across runs)
    // ------------------------------------------------------------------
    const r1 = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      preferredBlueprint: 'cinematic_zoom_overlay',
      fps: 30,
      deterministicOnly: true,
    });
    const r2 = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      preferredBlueprint: 'cinematic_zoom_overlay',
      fps: 30,
      deterministicOnly: true,
    });
    assert.strictEqual(r1.blueprint.blueprintHash, r2.blueprint.blueprintHash, 'Blueprint hashes must match identically');
    const frames1 = compileDeterministicKeyframes(r1.blueprint, 1);
    const frames2 = compileDeterministicKeyframes(r2.blueprint, 1);
    assert.strictEqual(JSON.stringify(frames1), JSON.stringify(frames2), 'Compiled keyframes must be byte-for-byte identical');
    assert.ok(r1.executionReport.finalEvaluation.passed, 'Deterministic transition should pass verification');
    results.push({
      num: 1,
      name: 'Reproducibility',
      detail: `Hash #${r1.blueprint.blueprintHash} identical across 2 runs (${frames1.length} deterministic frames)`,
    });

    // ------------------------------------------------------------------
    // TEST 2: Reference Zoom Transition Analysis & Recreation
    // ------------------------------------------------------------------
    const refZoomPath = path.join(TMP_DIR, 'ref_zoom.mp4');
    // Synthetic zoom-in reference: radial expanding rings & zoompan from 1.0 to 1.8 over 1.2s
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-ss',
        '1.0',
        '-t',
        '1.5',
        '-i',
        VID_A,
        '-vf',
        "setpts=PTS-STARTPTS,scale=320:180:force_original_aspect_ratio=increase,crop=320:180,zoompan=z='1+0.55*in_time':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=320x180:fps=30",
        '-t',
        '1.2',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        refZoomPath,
      ],
      { stdio: 'pipe' }
    );
    const refProfile = await analyzeReferenceTransitionVideo({
      mediaId: 'ref_zoom_test',
      mediaName: 'Ref Zoom In',
      filePath: refZoomPath,
      mediaDurationSec: 1.2,
      windowStartSec: 0,
      windowEndSec: 1.0,
    });
    assert.ok(refProfile.observable.sampleCount >= 8, 'Temporal analyzer must sample multiple frames');
    assert.notStrictEqual(refProfile.observable.zoomProgression, 'static', 'Reference zoom video must show non-static zoom progression');

    const refGen = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      referenceProfile: refProfile,
      fps: 30,
      deterministicOnly: true,
    });
    assert.ok(
      refGen.blueprint.effects.some((e) => e.effectId === 'zoom_directional' && e.enabled),
      'Recreated reference zoom transition must include zoom_directional'
    );
    const refSimCheck = refGen.executionReport.finalEvaluation.checks.find((c) => c.id === 'reference_similarity');
    assert.ok(refSimCheck && refSimCheck.passed, 'Reference similarity check must pass');
    results.push({
      num: 2,
      name: 'Reference Zoom Recreation',
      detail: `Observed ${refProfile.observable.zoomProgression} (${refProfile.observable.sampleCount} frames) -> recreated & passed similarity (${refSimCheck.score}/10)`,
    });

    // ------------------------------------------------------------------
    // TEST 3: Opposite-Direction Clips (Right 0° -> Left 180°)
    // ------------------------------------------------------------------
    const panRightPath = path.join(TMP_DIR, 'pan_right.mp4');
    const panLeftPath = path.join(TMP_DIR, 'pan_left.mp4');
    // Moving high-contrast pattern scrolling right (+x) vs left (-x)
    synthVideo(panRightPath, "testsrc2=size=480x180:rate=30,crop=320:180:x='max(0,160-t*75)':y=0", 2.0);
    synthVideo(panLeftPath, "testsrc2=size=480x180:rate=30,crop=320:180:x='min(160,t*75)':y=0", 2.0);
    const oppRes = await analyzeAndGenerateTransition({
      outgoingClip: makeClip('oppA', 'oppA', 'Pan Right', 0.2, 1.8),
      incomingClip: makeClip('oppB', 'oppB', 'Pan Left', 0.2, 1.8),
      outgoingMedia: { id: 'oppA', name: 'Pan Right', displayName: 'Pan Right', type: 'video', filePath: panRightPath, duration: 2.0 },
      incomingMedia: { id: 'oppB', name: 'Pan Left', displayName: 'Pan Left', type: 'video', filePath: panLeftPath, duration: 2.0 },
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 1.6,
      fps: 30,
      deterministicOnly: true,
    });
    const outDeg = oppRes.analysis.outgoing.cameraDirectionDeg;
    const inDeg = oppRes.analysis.incoming.cameraDirectionDeg;
    const diffDeg = Math.abs((((outDeg - inDeg) % 360) + 540) % 360 - 180);
    assert.ok(diffDeg >= 120, `Expected opposite directions (got out=${outDeg}°, in=${inDeg}°, diff=${diffDeg}°)`);
    assert.ok(
      oppRes.blueprint.effects.some((e) => e.effectId === 'rotation_controlled' && e.enabled),
      'Opposite-direction clips must engage rotational momentum bridge'
    );
    assert.ok(oppRes.executionReport.finalEvaluation.passed, 'Opposite-direction transition must pass verification');
    results.push({
      num: 3,
      name: 'Opposite-Direction Clips',
      detail: `Measured out=${outDeg}° vs in=${inDeg}° (Δ${diffDeg.toFixed(0)}°) -> bridged via ${oppRes.blueprint.transitionType} (${oppRes.executionReport.finalEvaluation.overallScore}/10)`,
    });

    // ------------------------------------------------------------------
    // TEST 4: Overlapping Clips (Double Overlay)
    // ------------------------------------------------------------------
    const ovRes = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      userGuidance: 'smooth overlapping double exposure',
      fps: 30,
      deterministicOnly: true,
    });
    assert.ok(
      ovRes.blueprint.effects.some((e) => e.effectId === 'double_overlay' && e.enabled),
      'Overlapping clips transition must enable double_overlay'
    );
    assert.ok(ovRes.executionReport.finalEvaluation.passed, 'Overlapping transition must pass verification');
    results.push({
      num: 4,
      name: 'Overlapping Clips',
      detail: `double_overlay active (${ovRes.blueprint.durationSec}s) -> verified (${ovRes.executionReport.finalEvaluation.overallScore}/10)`,
    });

    // ------------------------------------------------------------------
    // TEST 5: Mask-Based Transition
    // ------------------------------------------------------------------
    const maskRes = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      preferredBlueprint: 'character_mask_reveal',
      fps: 30,
      deterministicOnly: true,
    });
    assert.ok(maskRes.blueprint.mask.enabled && maskRes.blueprint.mask.kind !== 'none', 'Mask must be enabled');
    const maskCk = maskRes.executionReport.finalEvaluation.checks.find((c) => c.id === 'mask_integrity');
    assert.ok(maskCk && maskCk.passed, 'Mask integrity check must pass');
    assert.ok(maskRes.executionReport.finalEvaluation.passed, 'Mask transition must pass verification');
    results.push({
      num: 5,
      name: 'Mask-Based Transition',
      detail: `Mask "${maskRes.blueprint.mask.kind}" (${maskRes.blueprint.mask.scaleStart}->${maskRes.blueprint.mask.scaleEnd}), xfade=${mapBlueprintToFfmpegXfade(maskRes.blueprint)} (${maskRes.executionReport.finalEvaluation.overallScore}/10)`,
    });

    // ------------------------------------------------------------------
    // TEST 6: Detect & Auto-Correct Excessively Strong Camera Shake
    // ------------------------------------------------------------------
    const badShakeSpec = buildBlueprintTransition('rotational_impact');
    const badShakeBp: StructuredTransitionBlueprint = specToStructuredBlueprint(badShakeSpec, 30);
    // Deliberately inject excessive shake (above 0.72 / 42Hz threshold, within validator clamp 0.90/50Hz)
    badShakeBp.cameraMovement.shake.enabled = true;
    badShakeBp.cameraMovement.shake.intensity = 0.88;
    badShakeBp.cameraMovement.shake.frequency = 46;
    const shakeEff = badShakeBp.effects.find((e) => e.effectId === 'camera_shake');
    if (shakeEff) {
      shakeEff.enabled = true;
      shakeEff.params.intensity = 0.88;
      shakeEff.params.frequency = 46;
    } else {
      badShakeBp.effects.push({
        effectId: 'camera_shake',
        enabled: true,
        params: { mode: 'impact', intensity: 0.88, frequency: 46, duration: 0.35, decay: 6, microOnly: false },
      });
    }
    const shakeFix = await executeAndVerifyTransition({
      initialBlueprint: badShakeBp,
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingFilePath: VID_A,
      incomingFilePath: VID_B,
      planningMode: 'deterministic_cv',
      maxAttempts: 3,
    });
    assert.ok(
      shakeFix.report.attempts[0].detectedDefects.includes('EXCESSIVE_CAMERA_SHAKE'),
      'Attempt 1 must objectively detect EXCESSIVE_CAMERA_SHAKE'
    );
    assert.strictEqual(shakeFix.report.status, 'corrected', 'Status must be "corrected" after targeted shake repair');
    assert.ok(shakeFix.blueprint.cameraMovement.shake.intensity <= 0.72, 'Corrected shake intensity must be <= 0.72');
    assert.strictEqual(
      shakeFix.originalBlueprint.cameraMovement.shake.intensity,
      0.88,
      'Original blueprint must remain immutable for revert'
    );
    results.push({
      num: 6,
      name: 'Excessive Shake Detection & Repair',
      detail: `Detected EXCESSIVE_CAMERA_SHAKE (0.88/46Hz) -> auto-corrected to ${shakeFix.blueprint.cameraMovement.shake.intensity}/${shakeFix.blueprint.cameraMovement.shake.frequency}Hz in ${shakeFix.report.attemptsCount} attempts`,
    });

    // ------------------------------------------------------------------
    // TEST 7: Detect Black Frames & Opacity Discontinuities
    // ------------------------------------------------------------------
    const blackClipPath = path.join(TMP_DIR, 'black_clip.mp4');
    synthVideo(blackClipPath, 'color=c=black:s=320x180:r=30', 1.8);
    const badOpacityBp: StructuredTransitionBlueprint = specToStructuredBlueprint(
      buildBlueprintTransition('cinematic_zoom_overlay'),
      30
    );
    // Inject sharp opacity jump & incomplete settle
    badOpacityBp.incomingAnimation.keyframes = [
      { frame: 0, timeNorm: 0, posX: 0, posY: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 0, motionBlur: 0, easing: 'linear' },
      { frame: 1, timeNorm: 0.08, posX: 0, posY: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 0.92, motionBlur: 0, easing: 'linear' },
      { frame: 10, timeNorm: 1, posX: 0, posY: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 0.7, motionBlur: 0, easing: 'linear' },
    ];
    const blackPreview = await renderLowResTransitionPreview({
      blueprint: badOpacityBp,
      outgoingFilePath: blackClipPath,
      incomingFilePath: blackClipPath,
      outgoingClip: makeClip('blkA', 'blkA', 'Black A', 0, 1.5),
      incomingClip: makeClip('blkB', 'blkB', 'Black B', 0, 1.5),
    });
    assert.ok(blackPreview.ok, 'Black preview render should succeed');
    const blackEval = await evaluateRenderedTransition({
      blueprint: badOpacityBp,
      previewPath: blackPreview.previewPath,
      transitionStartSec: blackPreview.transitionStartSec,
      transitionEndSec: blackPreview.transitionEndSec,
      prevClipDur: 1.5,
      nextClipDur: 1.5,
      includeThumbnails: false,
    });
    const defectList = blackEval.defects.map((d) => d.code);
    assert.ok(defectList.includes('BLACK_FRAME_DETECTED'), 'Evaluator must detect BLACK_FRAME_DETECTED');
    assert.ok(defectList.includes('OPACITY_DISCONTINUITY'), 'Evaluator must detect OPACITY_DISCONTINUITY');
    results.push({
      num: 7,
      name: 'Black Frame & Opacity Discontinuity Detection',
      detail: `Objectively flagged [${defectList.join(', ')}] (overallScore=${blackEval.overallScore}/10)`,
    });

    // ------------------------------------------------------------------
    // TEST 8: Preview & Final Export Parameter Equivalence
    // ------------------------------------------------------------------
    const prevExp = buildBlueprintExportParams(r1.blueprint, 320, 180, 30);
    const fullExp = buildBlueprintExportParams(r1.blueprint, 1920, 1080, 30);
    assert.strictEqual(prevExp.xfadeTransition, fullExp.xfadeTransition, 'Preview and final export must use identical xfade operator');
    assert.strictEqual(
      prevExp.incomingHeadFilters.length,
      fullExp.incomingHeadFilters.length,
      'Preview and final export must apply the same incoming filter stages'
    );
    assert.strictEqual(
      prevExp.outgoingTailFilters.length,
      fullExp.outgoingTailFilters.length,
      'Preview and final export must apply the same outgoing filter stages'
    );
    assert.strictEqual(Boolean(prevExp.zoomPanExpr), Boolean(fullExp.zoomPanExpr), 'Zoompan presence must match between preview & export');
    results.push({
      num: 8,
      name: 'Preview ↔ Export Equivalence',
      detail: `Shared builder locked: xfade="${fullExp.xfadeTransition}", incomingFilters=${fullExp.incomingHeadFilters.length}, outgoingFilters=${fullExp.outgoingTailFilters.length}`,
    });

    // ------------------------------------------------------------------
    // TEST 9: User Edit & Save Recipe + Protect Approved Recipe from AI Overwrite
    // ------------------------------------------------------------------
    const editedBp: StructuredTransitionBlueprint = JSON.parse(JSON.stringify(r1.blueprint));
    editedBp.durationSec = 0.52;
    editedBp.intensity = 0.84;
    const saved = saveApprovedTransitionRecipe({
      name: '__TEST_ACCEPT_RECIPE__',
      description: 'Test approved recipe',
      tags: ['test', 'zoom'],
      originalBlueprint: r1.blueprint,
      userModifiedBlueprint: editedBp,
      approvedByUser: true,
      callerSource: 'user',
    });
    assert.ok(saved.ok && saved.recipe, 'User save must succeed');
    assert.strictEqual(saved.recipe.originalBlueprint.durationSec, r1.blueprint.durationSec, 'Original blueprint duration must be preserved');
    assert.strictEqual(saved.recipe.userModifiedBlueprint.durationSec, 0.52, 'User-modified blueprint duration must be saved');

    // Attempt unapproved AI overwrite on approved user recipe -> MUST BE REJECTED!
    const aiOverwrite = saveApprovedTransitionRecipe({
      id: saved.recipe.id,
      name: 'AI Overwrite Attempt',
      originalBlueprint: r1.blueprint,
      userModifiedBlueprint: r1.blueprint,
      approvedByUser: false,
      callerSource: 'ai',
    });
    assert.strictEqual(aiOverwrite.ok, false, 'Unapproved AI run must NEVER overwrite an approved user recipe');
    deleteTransitionRecipe(saved.recipe.id);
    results.push({
      num: 9,
      name: 'Edit, Save & Protect Approved Recipe',
      detail: `Saved orig(${r1.blueprint.durationSec}s) + userEdit(0.52s); unapproved AI overwrite strictly blocked`,
    });

    // ------------------------------------------------------------------
    // TEST 10: Unsupported Effects Explicitly Reported & Rejected
    // ------------------------------------------------------------------
    const unsupRes = await analyzeAndGenerateTransition({
      outgoingClip: clipA,
      incomingClip: clipB,
      outgoingMedia: mediaA,
      incomingMedia: mediaB,
      audioMedia: null,
      audioStartOffset: 0,
      cutTimeSec: 2.2,
      requestedEffects: ['character_segmentation_ai', 'nonexistent_quantum_blur'],
      fps: 30,
      deterministicOnly: true,
    });
    assert.strictEqual(unsupRes.executionReport.status, 'failed', 'Unsupported effects must produce status="failed"');
    assert.strictEqual(unsupRes.validation.valid, false, 'Validation must be false');
    assert.ok(
      unsupRes.executionReport.failureReasons.some((f) => f.code === 'CHARACTER_SEGMENTATION_UNAVAILABLE'),
      'Must report CHARACTER_SEGMENTATION_UNAVAILABLE transparently'
    );
    assert.ok(
      unsupRes.executionReport.failureReasons.some((f) => f.code === 'UNSUPPORTED_EFFECT'),
      'Must report UNSUPPORTED_EFFECT for unregistered effect ID'
    );
    // Also verify schema validator directly rejects unknown effect inside blueprint
    const badEffectBp: StructuredTransitionBlueprint = JSON.parse(JSON.stringify(r1.blueprint));
    badEffectBp.effects.push({ effectId: '3d_camera_projection', enabled: true, params: {} });
    const badVal = validateAndNormalizeBlueprint(badEffectBp);
    assert.strictEqual(badVal.valid, false, 'Blueprint validator must reject 3d_camera_projection');
    assert.ok(
      badVal.unsupportedEffects.some((u) => u.effectId === '3d_camera_projection'),
      'Unsupported effect list must include 3d_camera_projection'
    );
    results.push({
      num: 10,
      name: 'Unsupported Effects Explicitly Reported',
      detail: `Rejected character_segmentation_ai, 3d_camera_projection, and unknown IDs with explicit alternatives`,
    });

    console.log('\n=== ALL 10 MANDATORY ACCEPTANCE TESTS PASSED ===');
    for (const r of results) {
      console.log(`[PASS #${r.num}] ${r.name}: ${r.detail}`);
    }
  } finally {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

runAll().catch((err) => {
  console.error('\n[ACCEPTANCE TEST FAILED]', err);
  process.exit(1);
});
