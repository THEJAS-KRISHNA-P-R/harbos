import React, { useEffect, useRef, useState } from 'react';
import { createShipAssembly, type ShipSubMesh } from './shipMeshBuilder.ts';
import { computeShipCameraFraming } from './shipFraming.ts';

const SHIP_VS = `#version 300 es
precision highp float;
layout(location=0)in vec3 aP;layout(location=1)in vec3 aN;layout(location=2)in vec3 aC;layout(location=3)in vec3 aM;
uniform mat4 uP,uV,uM;out vec3 vW,vL,vN,vC,vM;
void main(){vec4 wp=uM*vec4(aP,1.);vW=wp.xyz;vL=aP;vN=normalize(mat3(uM)*aN);vC=aC;vM=aM;gl_Position=uP*uV*wp;}`;

const SHIP_FS = `#version 300 es
precision highp float;
#define S smoothstep
#define V vec3
const V L1=V(0.5625,0.7077,0.4355);
const V L2=V(-0.7538,-0.3518,-0.5528);
in V vW,vL,vN,vC,vM;uniform V uCam;uniform float uA;out vec4 oC;
void main(){
V N=normalize(vN),V1=normalize(uCam-vW),bc=vC;
float r=clamp(vM.x,.05,.98),m=clamp(vM.y,0.,1.),em=clamp(vM.z,0.,1.);
if(abs(N.y)>.85&&vL.y>.82&&vL.y<1.62&&abs(vL.x)>.05){
if(vL.z>1.15){bc*=.82+.18*S(.03,.08,abs(fract(vL.x*8.)-.5))*S(.015,.05,abs(fract(vL.z*1.1+floor(vL.x*8.)*.37)-.5));}
else{float tr=S(.18,.34,min(abs(fract((vL.x+vL.z)*14.)-.5),abs(fract((vL.x-vL.z)*14.)-.5)));
float by=S(.02,.06,abs(fract(vL.z*.85)-.5))*S(.02,.06,abs(fract(vL.x*.85)-.5));
bc*=(.88+.12*tr)*(.91+.09*by);r=mix(.68,.42,tr);}
}else if(vL.y>.20&&vL.y<1.92&&abs(vL.x)>.40&&abs(N.x)>.52){
bc*=.89+.11*S(.025,.075,abs(fract(vL.y*2.8)-.5))*S(.018,.055,abs(fract(vL.z*1.35)-.5));
if(vL.y<.48){r=.14;bc*=.90+.10*S(.22,.48,vL.y);}
}else if(vL.y>1.25&&vL.y<3.25&&vL.z>.45&&vL.z<2.60){
float pn=S(.02,.06,abs(fract((vL.x+vL.z)*1.8)-.5));
float ub=vL.y>2.90&&vL.y<3.16?(1.-S(2.95,3.16,vL.y))*.16:0.;
float uw=vL.y>2.02&&vL.y<2.28?(1.-S(2.05,2.28,vL.y))*.14:0.;
bc*=(.93+.07*pn)*(1.-ub-uw);
}
float n1=max(dot(N,L1),0.),n2=max(dot(N,L2),0.);
float f1=1.-max(dot(N,V1),0.),f2=f1*f1,fr=f2*f2;
float sp=pow(max(dot(N,normalize(L1+V1)),0.),mix(170.,10.,r*r))*mix(.20,1.08,1.-r);
V hm=mix(V(.24,.36,.52),V(.86,.92,1.),N.y*.5+.5)*.58;
V col=bc*(1.-m*.45)*(hm+V(1.05,.99,.92)*n1*.92+V(.52,.72,.94)*n2*.42)+mix(V(.95,.98,1.),bc,m*.75)*sp+V(.48,.76,.98)*fr*mix(.16,.58,1.-r)+bc*em*1.25;
col=pow(col/(col+V(.88)),V(0.9259259));
float a=uA<.99?clamp(uA+fr*.38,.35,.92):1.;
oC=vec4(col*a,a);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s) || 'shader error';
    gl.deleteShader(s);
    throw new Error(log);
  }
  return s;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram()!;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'link error';
    gl.deleteProgram(prog);
    throw new Error(log);
  }
  return prog;
}

function setPerspective(
  out: Float32Array,
  fovy: number,
  aspect: number,
  near: number,
  far: number,
  shiftX = 0,
  shiftY = 0
): void {
  const f = 1 / Math.tan(fovy * 0.5);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[8] = shiftX;
  out[9] = shiftY;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
}

function setLookAt(
  out: Float32Array,
  ex: number, ey: number, ez: number,
  tx: number, ty: number, tz: number
): void {
  let zx = ex - tx, zy = ey - ty, zz = ez - tz;
  const zl = Math.hypot(zx, zy, zz) || 1;
  zx /= zl; zy /= zl; zz /= zl;
  let xx = zz, xy = 0, xz = -zx;
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
}

function setModelTransform(
  out: Float32Array,
  heaveY: number,
  pitchX: number,
  rollZ: number,
  yawY: number,
  px = 0, py = 0, pz = 0,
  localSpinX = 0,
  localSpinY = 0,
  localSpinZ = 0
): void {
  const cy = Math.cos(yawY), sy = Math.sin(yawY);
  const cx = Math.cos(pitchX), sx = Math.sin(pitchX);
  const cz = Math.cos(rollZ), sz = Math.sin(rollZ);

  const r00 = cy * cz + sy * sx * sz, r01 = cx * sz, r02 = -sy * cz + cy * sx * sz;
  const r10 = -cy * sz + sy * sx * cz, r11 = cx * cz, r12 = sy * sz + cy * sx * cz;
  const r20 = sy * cx, r21 = -sx, r22 = cy * cx;

  if (localSpinX === 0 && localSpinY === 0 && localSpinZ === 0) {
    out[0] = r00; out[1] = r01; out[2] = r02; out[3] = 0;
    out[4] = r10; out[5] = r11; out[6] = r12; out[7] = 0;
    out[8] = r20; out[9] = r21; out[10] = r22; out[11] = 0;
    out[12] = px; out[13] = heaveY + py; out[14] = pz; out[15] = 1;
    return;
  }

  const lx = Math.cos(localSpinX), lsx = Math.sin(localSpinX);
  const ly = Math.cos(localSpinY), lsy = Math.sin(localSpinY);
  const lz = Math.cos(localSpinZ), lsz = Math.sin(localSpinZ);

  const m00 = ly * lz, m01 = lx * lsz + lsx * lsy * lz, m02 = lsx * lsz - lx * lsy * lz;
  const m10 = -ly * lsz, m11 = lx * lz - lsx * lsy * lsz, m12 = lsx * lz + lx * lsy * lsz;
  const m20 = lsy, m21 = -lsx * ly, m22 = lx * ly;

  out[0] = r00 * m00 + r10 * m01 + r20 * m02;
  out[1] = r01 * m00 + r11 * m01 + r21 * m02;
  out[2] = r02 * m00 + r12 * m01 + r22 * m02;
  out[3] = 0;

  out[4] = r00 * m10 + r10 * m11 + r20 * m12;
  out[5] = r01 * m10 + r11 * m11 + r21 * m12;
  out[6] = r02 * m10 + r12 * m11 + r22 * m12;
  out[7] = 0;

  out[8] = r00 * m20 + r10 * m21 + r20 * m22;
  out[9] = r01 * m20 + r11 * m21 + r21 * m22;
  out[10] = r02 * m20 + r12 * m21 + r22 * m22;
  out[11] = 0;

  out[12] = r00 * px + r10 * py + r20 * pz;
  out[13] = r01 * px + r11 * py + r21 * pz + heaveY;
  out[14] = r02 * px + r12 * py + r22 * pz;
  out[15] = 1;
}

interface GpuMesh {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  count: number;
  pivot: readonly [number, number, number];
}

function uploadSubMesh(gl: WebGL2RenderingContext, sub: ShipSubMesh): GpuMesh {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);

  const vertCount = sub.positions.length / 3;
  const interleaved = new Float32Array(vertCount * 12);
  const pos = sub.positions;
  const norm = sub.normals;
  const col = sub.colors;
  const mat = sub.matProps;
  for (let i = 0; i < vertCount; i++) {
    const s = i * 3;
    const d = i * 12;
    interleaved[d] = pos[s]!;
    interleaved[d + 1] = pos[s + 1]!;
    interleaved[d + 2] = pos[s + 2]!;
    interleaved[d + 3] = norm[s]!;
    interleaved[d + 4] = norm[s + 1]!;
    interleaved[d + 5] = norm[s + 2]!;
    interleaved[d + 6] = col[s]!;
    interleaved[d + 7] = col[s + 1]!;
    interleaved[d + 8] = col[s + 2]!;
    interleaved[d + 9] = mat[s]!;
    interleaved[d + 10] = mat[s + 1]!;
    interleaved[d + 11] = mat[s + 2]!;
  }

  const vbo = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, interleaved, gl.STATIC_DRAW);

  const stride = 48; // 12 floats * 4 bytes
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride, 24);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 3, gl.FLOAT, false, stride, 36);

  const ibo = gl.createBuffer()!;
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sub.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);

  return { vao, vbo, ibo, count: sub.indices.length, pivot: sub.pivot };
}

function detectSoftwareGl(): boolean {
  try {
    const probe = document.createElement('canvas').getContext('webgl2');
    if (!probe) return true;
    const ext = probe.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
    const gpu = String(probe.getParameter(param) || '');
    probe.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export const Ship3DCanvas: React.FC = () => {
  const hostRef = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let disposeScene: (() => void) | null = null;
    let idleHandle: number | null = null;
    let timeoutHandle: number | null = null;

    const initScene = (): void => {
      if (cancelled) return;
      const isSoftwareGl = detectSoftwareGl();
      const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const canvas = document.createElement('canvas');
    canvas.className = 'w-full h-full block touch-none cursor-grab active:cursor-grabbing';
    canvas.setAttribute('aria-label', 'Interactive 3D HarbourOS deep-sea fishing vessel');
    host.appendChild(canvas);

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: !isSoftwareGl,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    });

    if (!gl) {
      host.removeChild(canvas);
      setFallback(true);
      return;
    }

    let shipProg: WebGLProgram;
    try {
      shipProg = createProgram(gl, SHIP_VS, SHIP_FS);
    } catch {
      host.removeChild(canvas);
      setFallback(true);
      return;
    }

    const assembly = createShipAssembly();
    const hullGpu = uploadSubMesh(gl, assembly.hull);
    const radarGpu = uploadSubMesh(gl, assembly.radar);
    const propGpu = uploadSubMesh(gl, assembly.propeller);
    const craneGpu = uploadSubMesh(gl, assembly.crane);
    const drumGpu = uploadSubMesh(gl, assembly.netDrum);
    const flagGpu = uploadSubMesh(gl, assembly.flag);
    const glassGpu = uploadSubMesh(gl, assembly.glass);

    const uloc = (n: string) => gl.getUniformLocation(shipProg, n);
    const uProjShip = uloc('uP');
    const uViewShip = uloc('uV');
    const uModelShip = uloc('uM');
    const uCamShip = uloc('uCam');
    const uAlphaShip = uloc('uA');

    const proj = new Float32Array(16);
    const view = new Float32Array(16);
    const model = new Float32Array(16);

    let framing = computeShipCameraFraming(host.clientWidth || 1280, host.clientHeight || 720);
    let yaw = 0.66;
    let targetYaw = 0.66;
    let pitch = 0.24;
    let targetPitch = 0.24;
    let dist = framing.dist;
    let targetDist = framing.dist;
    let dragging = false;
    let hasOrbited = false;
    let hasZoomed = false;
    let lastX = 0;
    let lastY = 0;
    let lastPinchDist = 0;
    const activePointers = new Map<number, { x: number; y: number }>();
    let frameId = 0;
    let contextLost = false;
    let disposed = false;

    let projDirty = true;
    let tabHidden = typeof document !== 'undefined' ? document.hidden : false;
    let slowFrameStreak = 0;
    let ambientPausedForPerf = isSoftwareGl;
    let loopRunning = false;
    let ready = false;
    const dpr = isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const syncSize = () => {
      const cssW = Math.max(1, host.clientWidth);
      const cssH = Math.max(1, host.clientHeight);
      const w = Math.max(1, Math.round(cssW * dpr));
      const h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      framing = computeShipCameraFraming(cssW, cssH);
      if (!hasZoomed) {
        dist = framing.dist;
        targetDist = framing.dist;
      }
      setPerspective(
        proj,
        (framing.fovDeg * Math.PI) / 180,
        w / h,
        0.1,
        90,
        framing.shiftX,
        framing.shiftY
      );
      projDirty = true;
      if (ready) wakeLoop();
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(host);

    const getPinchDist = () => {
      const pts = Array.from(activePointers.values());
      if (pts.length < 2) return 0;
      return Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
    };

    const onPointerDown = (e: PointerEvent) => {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size >= 2) {
        dragging = false;
        lastPinchDist = getPinchDist();
      } else {
        dragging = true;
        lastX = e.clientX;
        lastY = e.clientY;
      }
      canvas.setPointerCapture?.(e.pointerId);
      wakeLoop();
    };
    const onPointerMove = (e: PointerEvent) => {
      if (activePointers.has(e.pointerId)) {
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (activePointers.size >= 2) {
        const pd = getPinchDist();
        if (lastPinchDist > 0 && pd > 0) {
          hasZoomed = true;
          targetDist = Math.max(
            framing.minDist,
            Math.min(framing.maxDist, targetDist * (lastPinchDist / pd))
          );
          wakeLoop();
        }
        lastPinchDist = pd;
        return;
      }
      if (dragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        if (Math.abs(dx) + Math.abs(dy) > 1) hasOrbited = true;
        targetYaw -= dx * 0.008;
        targetPitch = Math.max(-0.85, Math.min(1.15, targetPitch + dy * 0.006));
        wakeLoop();
      } else if (e.pointerType === 'mouse' && !reducedMotion && !hasOrbited && !ambientPausedForPerf) {
        const rect = canvas.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / rect.width - 0.5;
        const ny = (e.clientY - rect.top) / rect.height - 0.5;
        targetYaw = 0.66 - nx * 0.35;
        targetPitch = 0.24 - ny * 0.14;
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      activePointers.delete(e.pointerId);
      if (activePointers.size < 2) lastPinchDist = 0;
      if (activePointers.size === 1) {
        const remaining = Array.from(activePointers.values())[0]!;
        dragging = true;
        lastX = remaining.x;
        lastY = remaining.y;
      } else {
        dragging = false;
      }
    };
    const onDblClick = () => {
      hasOrbited = false;
      hasZoomed = false;
      targetYaw = 0.66;
      targetPitch = 0.24;
      targetDist = framing.dist;
      wakeLoop();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      hasZoomed = true;
      targetDist = Math.max(framing.minDist, Math.min(framing.maxDist, targetDist + e.deltaY * 0.009));
      wakeLoop();
    };
    const onContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
    };
    const onContextRestored = () => {
      contextLost = false;
      drawFrame(performance.now());
      wakeLoop();
    };

    const onVisibilityChange = () => {
      tabHidden = document.hidden;
      if (!tabHidden && !disposed && !contextLost && !reducedMotion) {
        lastTs = performance.now();
        wakeLoop();
      }
    };

    const evs: [EventTarget, string, EventListenerOrEventListenerObject, AddEventListenerOptions?][] = [
      [canvas, 'pointerdown', onPointerDown as EventListener],
      [window, 'pointermove', onPointerMove as EventListener],
      [window, 'pointerup', onPointerUp as EventListener],
      [window, 'pointercancel', onPointerUp as EventListener],
      [canvas, 'dblclick', onDblClick as EventListener],
      [canvas, 'wheel', onWheel as EventListener, { passive: false }],
      [canvas, 'webglcontextlost', onContextLost],
      [canvas, 'webglcontextrestored', onContextRestored],
      [document, 'visibilitychange', onVisibilityChange],
    ];
    for (const [t, k, fn, op] of evs) t.addEventListener(k, fn, op);

    let lastTs = performance.now();
    let lastDrawTs = 0;
    const startTs = lastTs;

    const drawFrame = (now: number) => {
      if (disposed || contextLost) return;
      const dt = Math.min(0.1, (now - lastTs) * 0.001);
      lastTs = now;
      const elapsed = reducedMotion ? 0 : (now - startTs) * 0.001;

      const damp = 1 - Math.exp(-7.5 * dt);
      yaw += (targetYaw - yaw) * damp;
      pitch += (targetPitch - pitch) * damp;
      dist += (targetDist - dist) * damp;

      const cp = Math.cos(pitch);
      const ex = Math.sin(yaw) * cp * dist;
      const ey = Math.sin(pitch) * dist + 1.05;
      const ez = Math.cos(yaw) * cp * dist;
      setLookAt(view, ex, ey, ez, 0, 1.05, 0);

      const heave = reducedMotion ? 0 : Math.sin(elapsed * 1.15) * 0.075;
      const shipPitch = reducedMotion ? 0.01 : Math.cos(elapsed * 0.95) * 0.020;
      const shipRoll = reducedMotion ? -0.01 : Math.sin(elapsed * 0.80) * 0.028;
      const slowTurntable = reducedMotion || dragging ? 0 : Math.sin(elapsed * 0.22) * 0.08;

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.CULL_FACE);

      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.useProgram(shipProg);
      if (projDirty) {
        gl.uniformMatrix4fv(uProjShip, false, proj);
        projDirty = false;
      }
      gl.uniformMatrix4fv(uViewShip, false, view);
      gl.uniform3f(uCamShip, ex, ey, ez);
      gl.uniform1f(uAlphaShip, 1.0);

      const drawMesh = (gpu: GpuMesh, spinX = 0, spinY = 0, spinZ = 0) => {
        setModelTransform(
          model,
          heave,
          shipPitch,
          shipRoll,
          slowTurntable,
          gpu.pivot[0],
          gpu.pivot[1],
          gpu.pivot[2],
          spinX,
          spinY,
          spinZ
        );
        gl.uniformMatrix4fv(uModelShip, false, model);
        gl.bindVertexArray(gpu.vao);
        gl.drawElements(gl.TRIANGLES, gpu.count, gl.UNSIGNED_INT, 0);
      };

      drawMesh(hullGpu);
      drawMesh(radarGpu, 0, elapsed * 2.8, 0);
      drawMesh(propGpu, 0, 0, elapsed * 7.5);
      drawMesh(craneGpu, 0, Math.sin(elapsed * 0.85) * 0.48, 0);
      drawMesh(drumGpu, elapsed * 1.35, 0, 0);
      drawMesh(flagGpu, 0, Math.sin(elapsed * 5.2) * 0.30, 0);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.uniform1f(uAlphaShip, 0.52);
      drawMesh(glassGpu);
      gl.depthMask(true);
    };

    const needsCameraStep = () =>
      dragging ||
      Math.abs(targetYaw - yaw) > 0.002 ||
      Math.abs(targetPitch - pitch) > 0.002 ||
      Math.abs(targetDist - dist) > 0.02;

    const wakeLoop = () => {
      if (disposed || tabHidden || contextLost) return;
      if (reducedMotion || ambientPausedForPerf) {
        if (!needsCameraStep() && !projDirty) return;
      }
      if (!loopRunning) {
        loopRunning = true;
        lastTs = performance.now();
        scheduleNext();
      }
    };

    const scheduleNext = () => {
      if (disposed || tabHidden || contextLost) {
        loopRunning = false;
        return;
      }
      frameId = requestAnimationFrame((ts) => {
        loopRunning = false;
        if (tabHidden || disposed || contextLost) return;

        const cameraActive = needsCameraStep() || projDirty;
        if ((reducedMotion || ambientPausedForPerf) && !cameraActive) {
          return;
        }

        const minIntervalMs = ambientPausedForPerf ? 33 : 0;
        if (ts - lastDrawTs >= minIntervalMs) {
          lastDrawTs = ts;
          const drawStart = performance.now();
          drawFrame(ts);
          const drawCostMs = performance.now() - drawStart;
          if (!dragging && !isSoftwareGl && drawCostMs > 20) {
            slowFrameStreak += 1;
            if (slowFrameStreak >= 6) {
              ambientPausedForPerf = true;
            }
          } else {
            slowFrameStreak = 0;
          }
        }

        if (!reducedMotion && !ambientPausedForPerf) {
          loopRunning = true;
          scheduleNext();
        } else if (needsCameraStep() || projDirty) {
          loopRunning = true;
          scheduleNext();
        }
      });
    };

    ready = true;
    drawFrame(startTs);
    if (!reducedMotion && !tabHidden && !ambientPausedForPerf) {
      loopRunning = true;
      scheduleNext();
    }

    disposeScene = () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      ro.disconnect();
      for (const [t, k, fn] of evs) t.removeEventListener(k, fn);
      for (const m of [hullGpu, radarGpu, propGpu, craneGpu, drumGpu, flagGpu, glassGpu]) {
        gl.deleteVertexArray(m.vao);
        gl.deleteBuffer(m.vbo);
        gl.deleteBuffer(m.ibo);
      }
      gl.deleteProgram(shipProg);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      if (canvas.parentNode === host) {
        host.removeChild(canvas);
      }
    };
    };

    const winWithIdle = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (typeof winWithIdle.requestIdleCallback === 'function') {
      idleHandle = winWithIdle.requestIdleCallback(initScene, { timeout: 250 });
    } else {
      timeoutHandle = window.setTimeout(initScene, 0);
    }

    return () => {
      cancelled = true;
      if (idleHandle !== null && typeof winWithIdle.cancelIdleCallback === 'function') {
        winWithIdle.cancelIdleCallback(idleHandle);
      }
      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
      }
      disposeScene?.();
    };
  }, []);

  if (fallback) {
    return (
      <div className="w-full h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
        HarbourOS Maritime Vessel View
      </div>
    );
  }

  return <div ref={hostRef} className="w-full h-full select-none" />;
};

export default Ship3DCanvas;
