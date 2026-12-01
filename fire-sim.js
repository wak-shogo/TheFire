/**
 * TheFire — Real-time GPU Eulerian Fluid & Physically-Based Optical Scattering Bonfire
 *
 * Physics & lighting pipeline:
 *   - Human-scale campfire convection (WebGL2 / WebGL1 Navier-Stokes fluid solver:
 *     buoyancy, entrainment, vorticity confinement, warm-started Jacobi pressure projection,
 *     Clamped MacCormack advection, exothermic combustion, & T^3 radiative cooling)
 *   - 7-octave 1/f pink noise (1/fゆらぎ) physically driving wood-gas pyrolysis jets & breeze
 *   - ZERO fake circular background glow: all ambient air & fog illumination is computed
 *     physically via a 4-level separable HDR optical scattering pyramid directly from the
 *     real-time emitted flame & glowing ember radiance
 *   - Wide dynamic Time Scale (0.05x .. 8.0x) with adaptive substepping
 *   - Smooth Camera Distance dolly (0.25m .. 4.00m) + rising physical sparks
 */
(function (global) {
  'use strict';

  /**
   * Multi-octave smooth 1/f (pink) noise generator.
   * Power spectral density follows S(f) ~ 1/f across 7 octaves.
   */
  class PinkNoise1D {
    constructor(baseFreq = 0.28, octaves = 7) {
      this.octaves = octaves;
      this.freqs = [];
      this.amps = [];
      this.phases = [];
      this.prev = [];
      this.next = [];
      let totalAmp = 0;

      for (let i = 0; i < octaves; i++) {
        const f = baseFreq * Math.pow(2, i);
        const a = 1.0 / Math.sqrt(Math.pow(2, i));
        this.freqs.push(f);
        this.amps.push(a);
        this.phases.push(Math.random());
        this.prev.push(Math.random());
        this.next.push(Math.random());
        totalAmp += a;
      }
      this.invNorm = 1.0 / totalAmp;
      this.value = 0.5;
    }

    step(dt) {
      let sum = 0;
      for (let i = 0; i < this.octaves; i++) {
        let p = this.phases[i] + dt * this.freqs[i];
        if (p >= 1.0) {
          const wraps = Math.floor(p);
          p -= wraps;
          this.prev[i] = wraps === 1 ? this.next[i] : Math.random();
          this.next[i] = Math.random();
        }
        this.phases[i] = p;
        const u = p * p * (3.0 - 2.0 * p);
        sum += (this.prev[i] + (this.next[i] - this.prev[i]) * u) * this.amps[i];
      }
      this.value = sum * this.invNorm;
      return this.value;
    }
  }

  const FULLSCREEN_VERT = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const NOISE_GLSL = `
    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    float vnoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash12(i);
      float b = hash12(i + vec2(1.0, 0.0));
      float c = hash12(i + vec2(0.0, 1.0));
      float d = hash12(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    float fbm(vec2 p) {
      float v = 0.0;
      float a = 0.5;
      mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        v += a * vnoise(p);
        p = rot * p * 2.03 + vec2(17.1, 31.7);
        a *= 0.5;
      }
      return v;
    }
  `;

  // 1. Human-scale campfire multi-jet fuel & heat emission driven by live 1/f pink noise
  const EMIT_STATE_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uState;
    uniform float uTime;
    uniform float uDt;
    uniform float uIntensity;
    uniform float uFireHalfW;
    uniform float uBaseY;
    uniform vec4 uJetNoise;
    uniform float uJetCenter;
    uniform float uFuelSwing;
    uniform float uJetVariance;
    uniform vec2 uTouchPos;
    uniform vec2 uTouchVel;
    uniform float uTouchActive;
    uniform float uAspect;
    ${NOISE_GLSL}

    void main() {
      vec4 st = texture2D(uState, vUv);

      float nx = (vUv.x - 0.5) / uFireHalfW;
      float ax = abs(nx);

      if (uIntensity > 0.002 && ax < 1.25 && vUv.y < uBaseY + 0.18) {
        float widthScale = mix(0.32, 1.05, clamp(uIntensity, 0.0, 1.35) / 1.35);
        float sx = nx / widthScale;

        float moundTop = uBaseY + 0.038 * exp(-sx * sx * 1.9) * mix(0.55, 1.25, min(uIntensity, 1.4));
        float moundBot = uBaseY - 0.015;

        float vertMask = smoothstep(moundBot - 0.012, moundBot + 0.018, vUv.y)
                       * smoothstep(moundTop + 0.026, moundTop - 0.008, vUv.y);

        // Five nimble wood-gap pyrolysis jets driven by live 1/f pink noise
        float s1 = sx + 0.66 + (uJetNoise.x - 0.5) * 0.16;
        float s2 = sx + 0.31 + (uJetNoise.y - 0.5) * 0.18;
        float s3 = sx + 0.00 + (uJetCenter  - 0.5) * 0.16;
        float s4 = sx - 0.30 + (uJetNoise.z - 0.5) * 0.18;
        float s5 = sx - 0.64 + (uJetNoise.w - 0.5) * 0.16;

        float f1 = mix(0.58, smoothstep(0.16, 0.86, uJetNoise.x), uJetVariance);
        float f2 = mix(0.62, smoothstep(0.12, 0.88, uJetNoise.y), uJetVariance);
        float f3 = mix(0.66, smoothstep(0.10, 0.86, uJetCenter),  uJetVariance);
        float f4 = mix(0.62, smoothstep(0.12, 0.88, uJetNoise.z), uJetVariance);
        float f5 = mix(0.58, smoothstep(0.16, 0.86, uJetNoise.w), uJetVariance);

        float j1 = exp(-s1 * s1 * 26.0) * (0.18 + 1.08 * f1);
        float j2 = exp(-s2 * s2 * 22.0) * (0.26 + 1.18 * f2);
        float j3 = exp(-s3 * s3 * 19.0) * (0.34 + 1.24 * f3);
        float j4 = exp(-s4 * s4 * 22.0) * (0.26 + 1.18 * f4);
        float j5 = exp(-s5 * s5 * 26.0) * (0.18 + 1.08 * f5);

        float baseHearth = exp(-sx * sx * 3.4) * 0.24;
        float jets = baseHearth + j1 * 0.68 + j2 * 1.02 + j3 * 1.15 + j4 * 1.00 + j5 * 0.68;

        float n1 = fbm(vec2(sx * 6.0, vUv.y * 18.0 - uTime * 5.2));
        float n2 = vnoise(vec2(sx * 13.0 + uTime * 2.1, vUv.y * 26.0 - uTime * 8.4));
        float turb = clamp((n1 * 0.60 + n2 * 0.55) * 1.45, 0.08, 1.55);

        // uFuelSwing modulates physical wood-gas emission in lockstep with [minBrightness, maxBrightness]
        float emit = vertMask * jets * turb * smoothstep(1.15, 0.78, abs(sx)) * uFuelSwing;
        float power = pow(clamp(uIntensity, 0.0, 1.5), 0.86);

        float fuelAdd = emit * power * 5.2 * uDt;
        float tempAdd = emit * mix(0.32, 1.18, clamp(power, 0.0, 1.25)) * 4.6 * uDt;

        st.r = min(1.85, st.r + tempAdd);
        st.g = min(1.55, st.g + fuelAdd);
      }

      if (uTouchActive > 0.5 && uIntensity > 0.02) {
        vec2 diff = vUv - uTouchPos;
        diff.x *= uAspect;
        float d2 = dot(diff, diff);
        float splash = exp(-d2 * 220.0);
        float speed = clamp(length(uTouchVel) * 0.012, 0.0, 1.0);
        st.r = min(1.8, st.r + splash * speed * 0.28 * min(uIntensity, 1.2));
        st.g = min(1.5, st.g + splash * speed * 0.22 * min(uIntensity, 1.2));
      }

      gl_FragColor = st;
    }
  `;

  // 2. Buoyancy, entrainment, 1/f breeze, & touch momentum
  const BUOYANCY_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uState;
    uniform float uTime;
    uniform float uDt;
    uniform float uBuoyancy;
    uniform float uIntensity;
    uniform float uFireHalfW;
    uniform float uBaseY;
    uniform float uBreeze;
    uniform float uBreathTurb;
    uniform vec2 uTouchPos;
    uniform vec2 uTouchVel;
    uniform float uTouchActive;
    uniform float uAspect;
    ${NOISE_GLSL}

    void main() {
      vec2 vel = texture2D(uVelocity, vUv).xy;
      vec4 st = texture2D(uState, vUv);

      float temp = st.r;
      float fuel = st.g;
      float smoke = st.b;

      float lift = (temp * 1.15 + fuel * 0.58 - smoke * 0.05) * uBuoyancy;
      vel.y += lift * uDt;

      float nx = (vUv.x - 0.5) / uFireHalfW;
      float pinchZone = smoothstep(0.50, 0.04, vUv.y) * smoothstep(2.0, 0.28, abs(nx));
      vel.x -= sign(nx) * min(abs(nx), 1.0) * pinchZone * uBuoyancy * 0.14 * (0.30 + 0.70 * min(uIntensity, 1.3)) * uDt;

      float heightFactor = smoothstep(uBaseY, 0.65, vUv.y);
      float lateralNoise = (vnoise(vec2(vUv.x * 8.5, vUv.y * 9.5 - uTime * 4.2)) - 0.5) * 2.0;
      float breathEddy = (vnoise(vec2(vUv.x * 13.0 + uTime * 3.1, vUv.y * 11.0 - uTime * 8.5)) - 0.5) * 2.0;
      float breathLateral = (sin(uTime * 7.5) * 0.45 + breathEddy * 1.35) * uBreathTurb;
      vel.x += (uBreeze * 0.52 * heightFactor + lateralNoise * (0.68 + 0.95 * uBreathTurb) * (0.16 + temp) + breathLateral * (0.28 + temp)) * uBuoyancy * uDt;

      // Blowing breath also fans turbulent upward lift directly off the hot coal bed
      float corePush = exp(-nx * nx * 3.0) * smoothstep(uBaseY + 0.14, uBaseY, vUv.y) * smoothstep(uBaseY - 0.025, uBaseY + 0.01, vUv.y);
      vel.y += corePush * uBuoyancy * (0.48 * min(uIntensity, 1.35) + 0.72 * uBreathTurb) * uDt;

      if (uTouchActive > 0.5) {
        vec2 diff = vUv - uTouchPos;
        diff.x *= uAspect;
        float d2 = dot(diff, diff);
        float w = exp(-d2 * 110.0);
        vel += uTouchVel * w;
      }

      vel *= exp(-0.85 * uDt);
      float maxSpd = uBuoyancy * 2.0;
      float spd = length(vel);
      if (spd > maxSpd) {
        vel = vel * (maxSpd / spd);
      }

      if (vUv.y < 0.012) {
        vel.y = max(0.0, vel.y);
      }

      gl_FragColor = vec4(vel, 0.0, 1.0);
    }
  `;

  // 3. Curl
  const CURL_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform vec2 uTexel;

    void main() {
      float vR = texture2D(uVelocity, vUv + vec2(uTexel.x, 0.0)).y;
      float vL = texture2D(uVelocity, vUv - vec2(uTexel.x, 0.0)).y;
      float uT = texture2D(uVelocity, vUv + vec2(0.0, uTexel.y)).x;
      float uB = texture2D(uVelocity, vUv - vec2(0.0, uTexel.y)).x;
      float w = 0.5 * ((vR - vL) - (uT - uB));
      gl_FragColor = vec4(w, 0.0, 0.0, 1.0);
    }
  `;

  // 4. Vorticity confinement
  const VORTICITY_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uCurl;
    uniform sampler2D uState;
    uniform vec2 uTexel;
    uniform float uCurlStrength;
    uniform float uDt;

    void main() {
      float cL = abs(texture2D(uCurl, vUv - vec2(uTexel.x, 0.0)).x);
      float cR = abs(texture2D(uCurl, vUv + vec2(uTexel.x, 0.0)).x);
      float cB = abs(texture2D(uCurl, vUv - vec2(0.0, uTexel.y)).x);
      float cT = abs(texture2D(uCurl, vUv + vec2(0.0, uTexel.y)).x);
      float cC = texture2D(uCurl, vUv).x;

      vec2 force = 0.5 * vec2(cT - cB, cL - cR);
      float len = length(force) + 1e-5;
      force = (force / len) * cC * uCurlStrength;

      vec4 st = texture2D(uState, vUv);
      float mask = smoothstep(0.04, 0.34, st.r + st.g + st.b * 0.35);
      mask *= smoothstep(1.0, 0.86, vUv.y);

      vec2 vel = texture2D(uVelocity, vUv).xy;
      vel += force * mask * uDt;
      gl_FragColor = vec4(vel, 0.0, 1.0);
    }
  `;

  // 5. Divergence
  const DIVERGENCE_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform vec2 uTexel;

    void main() {
      float uL = texture2D(uVelocity, vUv - vec2(uTexel.x, 0.0)).x;
      float uR = texture2D(uVelocity, vUv + vec2(uTexel.x, 0.0)).x;
      float vB = texture2D(uVelocity, vUv - vec2(0.0, uTexel.y)).y;
      float vT = texture2D(uVelocity, vUv + vec2(0.0, uTexel.y)).y;

      vec2 vC = texture2D(uVelocity, vUv).xy;
      if (vUv.x - uTexel.x < 0.0) uL = -vC.x;
      if (vUv.x + uTexel.x > 1.0) uR = -vC.x;
      if (vUv.y - uTexel.y < 0.0) vB = -vC.y;

      float div = 0.5 * (uR - uL + vT - vB);
      gl_FragColor = vec4(div, 0.0, 0.0, 1.0);
    }
  `;

  // 6. Scale/warm-start
  const CLEAR_SCALE_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uTex;
    uniform float uScale;

    void main() {
      gl_FragColor = texture2D(uTex, vUv) * uScale;
    }
  `;

  // 7. Jacobi Pressure Solve
  const PRESSURE_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uPressure;
    uniform sampler2D uDivergence;
    uniform vec2 uTexel;

    void main() {
      if (vUv.y > 1.0 - uTexel.y * 1.5) {
        gl_FragColor = vec4(0.0);
        return;
      }
      float pL = texture2D(uPressure, vUv - vec2(uTexel.x, 0.0)).x;
      float pR = texture2D(uPressure, vUv + vec2(uTexel.x, 0.0)).x;
      float pB = texture2D(uPressure, vUv - vec2(0.0, uTexel.y)).x;
      float pT = texture2D(uPressure, vUv + vec2(0.0, uTexel.y)).x;
      float div = texture2D(uDivergence, vUv).x;
      float p = (pL + pR + pB + pT - div) * 0.25;
      gl_FragColor = vec4(p, 0.0, 0.0, 1.0);
    }
  `;

  // 8. Subtract Pressure Gradient
  const GRAD_SUB_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uPressure;
    uniform sampler2D uVelocity;
    uniform vec2 uTexel;

    void main() {
      float pL = texture2D(uPressure, vUv - vec2(uTexel.x, 0.0)).x;
      float pR = texture2D(uPressure, vUv + vec2(uTexel.x, 0.0)).x;
      float pB = texture2D(uPressure, vUv - vec2(0.0, uTexel.y)).x;
      float pT = texture2D(uPressure, vUv + vec2(0.0, uTexel.y)).x;
      vec2 vel = texture2D(uVelocity, vUv).xy;
      vel -= 0.5 * vec2(pR - pL, pT - pB);

      if (vUv.x < uTexel.x * 1.5 || vUv.x > 1.0 - uTexel.x * 1.5) {
        vel.x *= 0.2;
      }
      if (vUv.y < uTexel.y * 1.5) {
        vel.y = max(0.0, vel.y);
      }

      gl_FragColor = vec4(vel, 0.0, 1.0);
    }
  `;

  // 9a. Semi-Lagrangian Advection
  const ADVECT_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uSource;
    uniform vec2 uTexel;
    uniform float uDt;
    uniform float uDissipation;

    void main() {
      vec2 vel = texture2D(uVelocity, vUv).xy;
      vec2 backUv = vUv - vel * uDt * uTexel;
      if (backUv.x < 0.0 || backUv.x > 1.0 || backUv.y < 0.0 || backUv.y > 1.0) {
        gl_FragColor = vec4(0.0);
        return;
      }
      gl_FragColor = texture2D(uSource, backUv) * uDissipation;
    }
  `;

  // 9b. Clamped MacCormack Advection
  const MACCORMACK_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uVelocity;
    uniform sampler2D uPhiN;
    uniform sampler2D uPhiHat;
    uniform vec2 uTexel;
    uniform float uDt;

    void main() {
      vec2 vel = texture2D(uVelocity, vUv).xy;
      vec2 backUv = vUv - vel * uDt * uTexel;
      vec2 fwdUv  = vUv + vel * uDt * uTexel;

      if (backUv.x < 0.0 || backUv.x > 1.0 || backUv.y < 0.0 || backUv.y > 1.0) {
        gl_FragColor = vec4(0.0);
        return;
      }

      vec4 phiN = texture2D(uPhiN, vUv);
      vec4 phiHat = texture2D(uPhiHat, vUv);
      vec4 phiBack = texture2D(uPhiHat, clamp(fwdUv, vec2(0.0), vec2(1.0)));

      vec4 res = phiHat + 0.5 * (phiN - phiBack);

      vec2 center = (floor(backUv / uTexel - 0.5) + 0.5) * uTexel;
      vec4 n00 = texture2D(uPhiN, clamp(center, vec2(0.0), vec2(1.0)));
      vec4 n10 = texture2D(uPhiN, clamp(center + vec2(uTexel.x, 0.0), vec2(0.0), vec2(1.0)));
      vec4 n01 = texture2D(uPhiN, clamp(center + vec2(0.0, uTexel.y), vec2(0.0), vec2(1.0)));
      vec4 n11 = texture2D(uPhiN, clamp(center + uTexel, vec2(0.0), vec2(1.0)));

      vec4 lo = min(min(n00, n10), min(n01, n11));
      vec4 hi = max(max(n00, n10), max(n01, n11));

      res = clamp(res, lo, hi);
      gl_FragColor = max(vec4(0.0), res);
    }
  `;

  // 10. Crisp Campfire Combustion & Radiative Cooling
  const COMBUSTION_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uState;
    uniform float uDt;
    uniform float uCooling;

    void main() {
      vec4 st = texture2D(uState, vUv);
      float temp = st.r;
      float fuel = st.g;
      float smoke = st.b;

      float ignition = smoothstep(0.04, 0.28, temp + 0.14);
      float burn = min(fuel, fuel * 5.6 * uDt) * ignition;
      fuel -= burn;
      temp += burn * 1.42;
      smoke = min(0.85, smoke + burn * 0.20);

      float coolRate = uCooling * (0.95 * temp + 2.25 * temp * temp * temp);
      temp = max(0.0, temp - coolRate * uDt);

      float topFade = smoothstep(1.0, 0.86, vUv.y);
      temp *= mix(0.82, 1.0, topFade);
      fuel *= exp(-1.65 * uDt) * mix(0.82, 1.0, topFade);
      smoke *= exp(-1.85 * uDt) * mix(0.80, 1.0, topFade);

      gl_FragColor = vec4(temp, fuel, smoke, 1.0);
    }
  `;

  // Shared physical blackbody emission & firewood log evaluation
  const RENDER_HELPERS_GLSL = `
    vec3 acesToneMap(vec3 x) {
      return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    }

    vec3 naturalFireRamp(float t) {
      vec3 c0 = vec3(0.0);
      vec3 c1 = vec3(0.62, 0.025, 0.001);
      vec3 c2 = vec3(1.85, 0.28, 0.006);
      vec3 c3 = vec3(3.15, 1.08, 0.07);
      vec3 c4 = vec3(4.55, 2.72, 0.50);
      vec3 c5 = vec3(6.40, 5.35, 3.05);

      vec3 col = mix(c0, c1, smoothstep(0.11, 0.24, t));
      col = mix(col, c2, smoothstep(0.22, 0.44, t));
      col = mix(col, c3, smoothstep(0.42, 0.72, t));
      col = mix(col, c4, smoothstep(0.70, 1.05, t));
      col = mix(col, c5, smoothstep(1.02, 1.46, t));
      return col;
    }

    vec3 customFireRamp(float t, vec3 base) {
      vec3 b = max(base, vec3(0.01));
      float maxC = max(b.r, max(b.g, b.b));
      vec3 normB = b / max(maxC, 0.001);

      vec3 c0 = vec3(0.0);
      vec3 c1 = pow(normB, vec3(2.4)) * 0.70;
      vec3 c2 = pow(normB, vec3(1.42)) * 2.00;
      vec3 c3 = mix(normB, vec3(1.0, 0.97, 0.90), 0.24) * 3.30;
      vec3 c4 = mix(normB, vec3(1.0, 0.99, 0.95), 0.62) * 4.70;
      vec3 c5 = mix(vec3(1.0), normB, 0.14) * 6.40;

      vec3 col = mix(c0, c1, smoothstep(0.11, 0.24, t));
      col = mix(col, c2, smoothstep(0.22, 0.44, t));
      col = mix(col, c3, smoothstep(0.42, 0.72, t));
      col = mix(col, c4, smoothstep(0.70, 1.05, t));
      col = mix(col, c5, smoothstep(1.02, 1.46, t));
      return col;
    }

    vec3 fireColor(float t, vec3 baseColor, float isNatural) {
      vec3 nat = naturalFireRamp(t);
      vec3 cus = customFireRamp(t, baseColor);
      return mix(cus, nat, isNatural);
    }

    vec3 exposeAndToneMap(vec3 hdrCol, float brightness) {
      float b = clamp(brightness, 0.0, 1.5);
      if (b <= 0.0005) return vec3(0.0);
      float preExposure = mix(0.22, 1.25, pow(min(b, 1.0), 0.72)) * (b > 1.0 ? (1.0 + (b - 1.0) * 1.45) : 1.0);
      vec3 mapped = acesToneMap(hdrCol * preExposure);
      float postCeiling = pow(min(b, 1.0), 0.68) * (b > 1.0 ? (1.0 + (b - 1.0) * 0.25) : 1.0);
      return clamp(mapped * postCeiling, 0.0, 1.0);
    }

    float sdSegment(vec2 p, vec2 a, vec2 b, out float along) {
      vec2 pa = p - a;
      vec2 ba = b - a;
      along = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
      return length(pa - ba * along);
    }

    vec3 evalCampfireLogs(vec2 simUv, float fireHalfW, float baseY, float aspect, float time, float emberHeat) {
      vec2 p = vec2((simUv.x - 0.5) / fireHalfW, (simUv.y - baseY) / (fireHalfW * aspect));

      if (abs(p.x) > 1.32 || p.y < -0.52 || p.y > 0.52) {
        return vec3(0.0);
      }

      float grain = fbm(p * vec2(12.0, 24.0) + vec2(3.1, 1.7));
      float cracks = vnoise(p * vec2(28.0, 36.0) + vec2(0.0, -time * 0.05));
      float rough = (grain - 0.5) * 0.020;

      float h1, h2, h3, h4;
      float d1 = sdSegment(p, vec2(-0.86, -0.14), vec2(0.25, 0.13), h1) - 0.064 + rough;
      float d2 = sdSegment(p, vec2(0.88, -0.13), vec2(-0.23, 0.12), h2) - 0.062 + rough;
      float d3 = sdSegment(p, vec2(-0.74, -0.21), vec2(0.40, -0.05), h3) - 0.068 + rough;
      float d4 = sdSegment(p, vec2(0.76, -0.20), vec2(-0.38, -0.03), h4) - 0.066 + rough;

      float d = min(min(d1, d2), min(d3, d4));
      float logAlpha = smoothstep(0.014, -0.008, d);

      float bedDist = length(vec2(p.x * 0.98, (p.y + 0.16) * 3.1));
      float bedNoise = fbm(vec2(p.x * 12.0, p.y * 19.0) + vec2(time * 0.04, -time * 0.03));
      float pulse = 0.78 + 0.22 * sin(time * 1.4 + p.x * 4.5 + bedNoise * 5.0);
      float coalBed = smoothstep(0.90, 0.16, bedDist) * smoothstep(0.32, 0.78, bedNoise) * pulse;

      float innerHeat = exp(-p.x * p.x * 2.4) * smoothstep(-0.32, 0.14, p.y);
      float crackGlow = logAlpha * innerHeat * smoothstep(0.48, 0.85, cracks * 0.65 + grain * 0.48) * pulse;
      float rimGlow = smoothstep(0.022, 0.0, abs(d)) * innerHeat * 0.78 * pulse;

      float totalEmber = (coalBed * 0.76 + crackGlow * 0.98 + rimGlow * 0.68) * emberHeat;
      float shade = 0.4 + 0.6 * grain;
      return vec3(logAlpha, totalEmber, shade);
    }
  `;

  // 11a. Physical HDR Light Emission Extraction (pure central fire + glowing embers ONLY!)
  const LIGHT_EMIT_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uState;
    uniform float uTime;
    uniform float uAspect;
    uniform float uFireHalfW;
    uniform float uBaseY;
    uniform float uCameraDist;
    uniform float uAnchorY;
    uniform vec3 uBaseColor;
    uniform float uIsNatural;
    uniform float uEmberHeat;
    uniform float uEncodeScale;
    ${NOISE_GLSL}
    ${RENDER_HELPERS_GLSL}

    void main() {
      vec2 simUv = vec2(
        (vUv.x - 0.5) * uCameraDist + 0.5,
        (vUv.y - uAnchorY) * uCameraDist + uBaseY
      );

      vec3 emitted = vec3(0.0);

      if (simUv.x >= 0.0 && simUv.x <= 1.0 && simUv.y >= 0.0 && simUv.y <= 1.0) {
        vec4 st = texture2D(uState, simUv);
        float edge = smoothstep(0.0, 0.03, simUv.x) * smoothstep(1.0, 0.97, simUv.x)
                   * smoothstep(0.0, 0.02, simUv.y) * smoothstep(1.0, 0.95, simUv.y);
        float temp = st.r * edge;
        float fuel = st.g * edge;
        float effectiveTemp = temp + fuel * 0.14 * smoothstep(0.18, 0.65, temp);

        emitted += fireColor(effectiveTemp, uBaseColor, uIsNatural);
      }

      // Glowing coals & log fissures also emit real physical light
      vec3 logInfo = evalCampfireLogs(simUv, uFireHalfW, uBaseY, uAspect, uTime, uEmberHeat);
      emitted += fireColor(logInfo.y * 0.94, uBaseColor, uIsNatural) * 0.55;

      // Pure emitted radiance (zero artificial circles!)
      gl_FragColor = vec4(emitted * uEncodeScale, 1.0);
    }
  `;

  // 11b. Separable 9-tap Gaussian Optical Scattering Pass (for multi-scale volumetric air/fog light)
  const BLUR_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uDir;

    void main() {
      vec3 c = texture2D(uTex, vUv).rgb * 0.22702703;
      vec2 o1 = uDir * 1.38461538;
      vec2 o2 = uDir * 3.23076923;
      vec2 o3 = uDir * 5.15;

      // Clamped sampling with zero-border guard prevents bright streaks sticking to screen edge
      vec2 uv1p = vUv + o1;
      vec2 uv1m = vUv - o1;
      vec2 uv2p = vUv + o2;
      vec2 uv2m = vUv - o2;
      vec2 uv3p = vUv + o3;
      vec2 uv3m = vUv - o3;

      if (uv1p.x >= 0.0 && uv1p.x <= 1.0 && uv1p.y >= 0.0 && uv1p.y <= 1.0) c += texture2D(uTex, uv1p).rgb * 0.245;
      if (uv1m.x >= 0.0 && uv1m.x <= 1.0 && uv1m.y >= 0.0 && uv1m.y <= 1.0) c += texture2D(uTex, uv1m).rgb * 0.245;
      if (uv2p.x >= 0.0 && uv2p.x <= 1.0 && uv2p.y >= 0.0 && uv2p.y <= 1.0) c += texture2D(uTex, uv2p).rgb * 0.105;
      if (uv2m.x >= 0.0 && uv2m.x <= 1.0 && uv2m.y >= 0.0 && uv2m.y <= 1.0) c += texture2D(uTex, uv2m).rgb * 0.105;
      if (uv3p.x >= 0.0 && uv3p.x <= 1.0 && uv3p.y >= 0.0 && uv3p.y <= 1.0) c += texture2D(uTex, uv3p).rgb * 0.0365;
      if (uv3m.x >= 0.0 && uv3m.x <= 1.0 && uv3m.y >= 0.0 && uv3m.y <= 1.0) c += texture2D(uTex, uv3m).rgb * 0.0365;

      gl_FragColor = vec4(c, 1.0);
    }
  `;

  // 11c. High-DPI Final Composite: Pure Central Fire + Physically-Scattered Volumetric Air Fog
  const DISPLAY_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D uState;
    uniform sampler2D uVelocity;
    uniform sampler2D uScatter0;
    uniform sampler2D uScatter1;
    uniform sampler2D uScatter2;
    uniform sampler2D uScatter3;
    uniform vec2 uSimTexel;
    uniform float uTime;
    uniform float uAspect;
    uniform float uFireHalfW;
    uniform float uBaseY;
    uniform float uCameraDist;
    uniform float uAnchorY;
    uniform vec3 uBaseColor;
    uniform float uIsNatural;
    uniform float uBrightness;
    uniform float uEmberHeat;
    uniform float uDecodeScale;
    ${NOISE_GLSL}
    ${RENDER_HELPERS_GLSL}

    vec4 sampleBicubic(sampler2D tex, vec2 uv, vec2 texel) {
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        return vec4(0.0);
      }
      vec2 pos = uv / texel - 0.5;
      vec2 f = fract(pos);
      vec2 i = floor(pos);

      vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
      vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
      vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
      vec2 w3 = f * f * (-0.5 + 0.5 * f);

      vec2 s0 = w0 + w1;
      vec2 s1 = w2 + w3;
      vec2 o0 = (i - 0.5 + w1 / s0) * texel;
      vec2 o1 = (i + 1.5 + w3 / s1) * texel;

      vec4 t00 = texture2D(tex, clamp(vec2(o0.x, o0.y), vec2(0.0), vec2(1.0)));
      vec4 t10 = texture2D(tex, clamp(vec2(o1.x, o0.y), vec2(0.0), vec2(1.0)));
      vec4 t01 = texture2D(tex, clamp(vec2(o0.x, o1.y), vec2(0.0), vec2(1.0)));
      vec4 t11 = texture2D(tex, clamp(vec2(o1.x, o1.y), vec2(0.0), vec2(1.0)));

      float edge = smoothstep(0.0, 0.03, uv.x) * smoothstep(1.0, 0.97, uv.x)
                 * smoothstep(0.0, 0.02, uv.y) * smoothstep(1.0, 0.95, uv.y);

      return max(vec4(0.0),
        ((t00 * s0.x + t10 * s1.x) * s0.y +
         (t01 * s0.x + t11 * s1.x) * s1.y) * edge
      );
    }

    void main() {
      vec2 simUv = vec2(
        (vUv.x - 0.5) * uCameraDist + 0.5,
        (vUv.y - uAnchorY) * uCameraDist + uBaseY
      );

      vec4 coarseSt = sampleBicubic(uState, simUv, uSimTexel);
      vec2 vel = (simUv.x >= 0.0 && simUv.x <= 1.0 && simUv.y >= 0.0 && simUv.y <= 1.0)
               ? texture2D(uVelocity, simUv).xy
               : vec2(0.0);

      float heatMask = smoothstep(0.05, 0.45, coarseSt.r + coarseSt.g * 0.4);
      vec2 shimmerUv = vec2(simUv.x * uAspect * 6.5, simUv.y * 6.5 - uTime * 5.0);
      vec2 microOffset = vec2(
        fbm(shimmerUv) - 0.5,
        fbm(shimmerUv + vec2(13.7, 5.3)) - 0.5
      ) * 0.0080 * heatMask;

      vec4 st = sampleBicubic(uState, simUv + microOffset, uSimTexel);
      float temp = st.r;
      float fuel = st.g;
      float smoke = st.b;

      float detail = fbm(vec2(simUv.x * uAspect * 10.0, simUv.y * 9.5 - uTime * 6.2) - vel * 0.0014);
      float edgeSculpt = (detail - 0.49) * 0.24 * smoothstep(0.05, 0.50, temp);
      float effectiveTemp = max(0.0, temp + edgeSculpt);
      effectiveTemp += fuel * 0.15 * smoothstep(0.18, 0.65, temp);

      // 4-scale physically scattered light derived strictly from the real emitted flame & embers
      vec3 s0 = texture2D(uScatter0, vUv).rgb * uDecodeScale;
      vec3 s1 = texture2D(uScatter1, vUv).rgb * uDecodeScale;
      vec3 s2 = texture2D(uScatter2, vUv).rgb * uDecodeScale;
      vec3 s3 = texture2D(uScatter3, vUv).rgb * uDecodeScale;

      // Subtle atmospheric night air / drifting fog density + actual rising fluid smoke
      // Only illuminates where real photons from the flame actually reach!
      float airMist = fbm(vec2(vUv.x * uAspect * 2.1 - uTime * 0.035, vUv.y * 2.1 - uTime * 0.075));
      float smokeVis = smoothstep(0.04, 0.80, smoke) * (1.0 - smoothstep(0.18, 0.55, effectiveTemp));
      float fogDensity = 0.72 + 0.48 * airMist + 1.45 * smokeVis;

      // Near optical bloom + mid/far volumetric fog scattering
      vec3 opticalScatter = s0 * 0.15 + s1 * 0.15 + (s2 * 0.15 + s3 * 0.13) * fogDensity;

      // Sculpted firewood logs & glowing coal embers
      vec3 logInfo = evalCampfireLogs(simUv, uFireHalfW, uBaseY, uAspect, uTime, uEmberHeat);
      float logAlpha = logInfo.x;
      float emberTemp = logInfo.y;
      float logShade = logInfo.z;

      // Pure flame emission
      vec3 flameCol = fireColor(effectiveTemp, uBaseColor, uIsNatural);
      float flameOpacity = smoothstep(0.11, 0.42, effectiveTemp);

      // Start from pure night air illuminated ONLY by physical flame scattering (ZERO circular gradient!)
      vec3 col = opticalScatter;

      // Charred wood logs reflect only the real nearby scattered firelight (s0 + s1)
      vec3 logBounceLight = (s0 * 0.08 + s1 * 0.06) * logShade;
      vec3 charcoalCol = vec3(0.008, 0.006, 0.005) * logShade + logBounceLight;
      vec3 emberCol = fireColor(emberTemp * 0.94, uBaseColor, uIsNatural) * 0.78;

      col = mix(col, charcoalCol, logAlpha * (1.0 - flameOpacity * 0.88));
      col += emberCol;
      col += flameCol;

      col = exposeAndToneMap(col, uBrightness);

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  // Fallback Procedural Fire (also zero fake circle — pure flame + inline multi-tap air scatter!)
  const FALLBACK_FIRE_FRAG = `
    precision highp float;
    varying vec2 vUv;
    uniform float uTime;
    uniform float uAspect;
    uniform float uFireHalfW;
    uniform float uBaseY;
    uniform float uCameraDist;
    uniform float uAnchorY;
    uniform vec3 uBaseColor;
    uniform float uIsNatural;
    uniform float uBrightness;
    uniform float uEmberHeat;
    uniform float uIntensity;
    uniform float uBreeze;
    uniform vec2 uTouchPos;
    uniform vec2 uTouchVel;
    uniform float uTouchActive;
    ${NOISE_GLSL}
    ${RENDER_HELPERS_GLSL}

    float evalFallbackTemp(vec2 simUv) {
      float nx = (simUv.x - 0.5) / uFireHalfW;
      float ny = max(0.0, simUv.y - uBaseY);

      float sway = (uBreeze * 0.22 + sin(uTime * 2.4 + 1.2) * 0.04) * ny * 2.2;
      if (uTouchActive > 0.5) {
        vec2 td = simUv - uTouchPos;
        td.x *= uAspect;
        sway += clamp(uTouchVel.x * 0.0012, -0.35, 0.35) * exp(-dot(td, td) * 28.0);
      }

      vec2 q = vec2(nx - sway, ny);
      float fireH = mix(0.16, 0.72, clamp(uIntensity, 0.0, 1.4) / 1.4);

      float t = uTime * mix(2.2, 3.8, min(uIntensity, 1.3));
      vec2 w1 = vec2(
        fbm(vec2(q.x * 3.0, q.y * 4.2 - t * 1.15)),
        fbm(vec2(q.x * 3.0 + 5.2, q.y * 4.2 - t * 1.35))
      ) - 0.5;

      vec2 warped = q + w1 * vec2(0.58, 0.30) * smoothstep(0.0, 0.28, ny);
      float nFine = fbm(vec2(warped.x * 5.8, warped.y * 7.2 - t * 1.95));

      float widthAtY = mix(0.86, 0.14, clamp(ny / max(fireH, 0.08), 0.0, 1.0));
      float radial = abs(warped.x) / max(widthAtY, 0.09);
      float heightDecay = 1.0 - smoothstep(0.0, fireH * (0.78 + 0.50 * nFine), ny);

      float temp = heightDecay * exp(-radial * radial * 1.65) * (0.72 + 0.92 * nFine) * (0.48 + 0.92 * min(uIntensity, 1.4));
      temp *= smoothstep(uBaseY - 0.02, uBaseY + 0.035, simUv.y);
      return max(0.0, temp - 0.12);
    }

    void main() {
      vec2 simUv = vec2(
        (vUv.x - 0.5) * uCameraDist + 0.5,
        (vUv.y - uAnchorY) * uCameraDist + uBaseY
      );

      float temp = evalFallbackTemp(simUv);

      // Local multi-sample physical scatter from actual flame shape (no static circle)
      float sc = 0.0;
      sc += evalFallbackTemp(simUv + vec2( 0.06,  0.00)) * 0.14;
      sc += evalFallbackTemp(simUv + vec2(-0.06,  0.00)) * 0.14;
      sc += evalFallbackTemp(simUv + vec2( 0.00,  0.08)) * 0.14;
      sc += evalFallbackTemp(simUv + vec2( 0.00, -0.08)) * 0.14;
      sc += evalFallbackTemp(simUv + vec2( 0.14,  0.08)) * 0.09;
      sc += evalFallbackTemp(simUv + vec2(-0.14,  0.08)) * 0.09;
      sc += evalFallbackTemp(simUv + vec2( 0.14, -0.08)) * 0.09;
      sc += evalFallbackTemp(simUv + vec2(-0.14, -0.08)) * 0.09;

      float airMist = fbm(vec2(vUv.x * uAspect * 2.1 - uTime * 0.035, vUv.y * 2.1 - uTime * 0.075));
      vec3 scatterCol = fireColor(sc * 0.72, uBaseColor, uIsNatural) * (0.28 + 0.18 * airMist);

      vec3 logInfo = evalCampfireLogs(simUv, uFireHalfW, uBaseY, uAspect, uTime, uEmberHeat);
      vec3 flameCol = fireColor(temp, uBaseColor, uIsNatural);
      float flameOpacity = smoothstep(0.11, 0.42, temp);

      vec3 col = scatterCol;
      vec3 charcoalCol = vec3(0.008, 0.006, 0.005) * logInfo.z + scatterCol * 0.14 * logInfo.z;
      col = mix(col, charcoalCol, logInfo.x * (1.0 - flameOpacity * 0.88));
      col += fireColor(logInfo.y * 0.94, uBaseColor, uIsNatural) * 0.78;
      col += flameCol;

      col = exposeAndToneMap(col, uBrightness);

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  // 12. Additive Glowing Sparks / Embers Particle Shaders
  const SPARK_VERT = `
    attribute vec2 aPos;
    attribute float aSize;
    attribute float aHeat;
    attribute float aAlpha;
    varying float vHeat;
    varying float vAlpha;
    uniform float uDpr;
    uniform float uCameraDist;
    uniform float uAnchorY;
    uniform float uBaseY;

    void main() {
      vHeat = aHeat;
      vAlpha = aAlpha;
      vec2 screenPos = vec2(
        (aPos.x - 0.5) / uCameraDist + 0.5,
        (aPos.y - uBaseY) / uCameraDist + uAnchorY
      );
      gl_Position = vec4(screenPos * 2.0 - 1.0, 0.0, 1.0);
      gl_PointSize = max(1.5, (aSize / pow(uCameraDist, 0.65)) * uDpr);
    }
  `;

  const SPARK_FRAG = `
    precision highp float;
    varying float vHeat;
    varying float vAlpha;
    uniform vec3 uBaseColor;
    uniform float uIsNatural;
    uniform float uBrightness;

    void main() {
      vec2 d = gl_PointCoord - 0.5;
      float r2 = dot(d, d);
      if (r2 > 0.25) discard;

      float core = exp(-r2 * 24.0);
      float halo = exp(-r2 * 7.0) * 0.52;
      float shape = core + halo;

      vec3 natCol = mix(vec3(1.0, 0.28, 0.02), vec3(1.0, 0.92, 0.55), clamp(vHeat, 0.0, 1.0));
      vec3 b = max(uBaseColor, vec3(0.05));
      b /= max(b.r, max(b.g, b.b));
      vec3 cusCol = mix(b, vec3(1.0, 0.96, 0.88), clamp(vHeat * 0.78, 0.0, 1.0));
      vec3 col = mix(cusCol, natCol, uIsNatural);

      float bClamped = clamp(uBrightness, 0.0, 1.5);
      float lumScale = pow(min(bClamped, 1.0), 0.72) * (bClamped > 1.0 ? (1.0 + (bClamped - 1.0) * 0.4) : 1.0);
      float a = shape * vAlpha * lumScale;
      gl_FragColor = vec4(col * a * 1.65, a);
    }
  `;

  function hexToRgb(hex) {
    const clean = (hex || '#ff6a14').replace('#', '');
    const num = parseInt(clean.length === 3
      ? clean.split('').map(c => c + c).join('')
      : clean, 16);
    if (Number.isNaN(num)) return [1.0, 0.415, 0.078];
    return [
      ((num >> 16) & 255) / 255,
      ((num >> 8) & 255) / 255,
      (num & 255) / 255,
    ];
  }

  class FireSimulation {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.isWebGL2 = false;
      this.useFluidSim = false;
      this.contextLost = false;

      // User parameters
      this.baseColor = [1.0, 0.415, 0.078]; // #ff6a14
      this.isNaturalColor = 1.0;
      this.intensity = 0.55;         // 0.01 .. 1.50
      this.timeScale = 1.0;          // 0.05 .. 8.00
      this.targetCameraDist = 1.25;  // 0.25 .. 4.00
      this.cameraDist = 1.25;
      this.minBrightness = 0.35;     // 0.00 .. 1.50
      this.maxBrightness = 0.95;     // 0.01 .. 1.50
      this.fadeIntensityMul = 1.0;
      this.fadeEmberMul = 1.0;
      this.fadeBrightnessMul = 1.0;

      // Internal state
      this.time = 10.0 + Math.random() * 40.0;
      this.width = 1;
      this.height = 1;
      this.dpr = 1;
      this.aspect = 1;
      this.simW = 148;
      this.simH = 296;
      this.fireHalfW = 0.32;
      this.baseY = 0.085;
      this.anchorY = 0.14;
      this.currentBrightness = 0.95;
      this.fuelSwing = 1.0;
      this.jetVariance = 0.7;
      this.delayedSurge = 0.5;

      // 1/f pink noise streams (all physically drive the flame & air)
      this.masterPink = new PinkNoise1D(0.32, 7);
      this.breezePink = new PinkNoise1D(0.24, 6);
      this.jetPinks = [
        new PinkNoise1D(0.42, 7),
        new PinkNoise1D(0.46, 7),
        new PinkNoise1D(0.40, 7),
        new PinkNoise1D(0.45, 7),
        new PinkNoise1D(0.43, 7),
      ];
      this.jetVals = [0.5, 0.5, 0.5, 0.5, 0.5];
      this.breezeVal = 0.0;

      // Breath interaction state (oxygen boost lingers warmly; wind gust is immediate)
      this.breathInputLevel = 0.0;
      this.breathInputPeak = 0.0;
      this.breathWind = 0.0;
      this.breathOxygen = 0.0;
      this.lastEmberHeat = 0.55;
      this.lastEffInt = 0.55;

      // Touch interaction state
      this.touchActive = false;
      this.touchPos = [0.5, 0.25];
      this.touchVel = [0.0, 0.0];

      // Spark particle pool
      this.sparkCount = 160;
      this.sparks = [];
      this.sparkData = new Float32Array(this.sparkCount * 5);

      this.scatterFbos = null;
      this.scatterW = 0;
      this.scatterH = 0;

      this._initSparks();
      this._initWebGL();
      this._bindContextEvents();
    }

    _bindContextEvents() {
      this.canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.contextLost = true;
      }, false);

      this.canvas.addEventListener('webglcontextrestored', () => {
        this.contextLost = false;
        this._initWebGL();
        this.resize();
      }, false);
    }

    _initWebGL() {
      const attrs = {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      };

      let gl = this.canvas.getContext('webgl2', attrs);
      this.isWebGL2 = Boolean(gl);
      if (!gl) {
        gl = this.canvas.getContext('webgl', attrs) || this.canvas.getContext('experimental-webgl', attrs);
      }
      if (!gl) {
        console.error('WebGL is not supported in this browser.');
        return;
      }
      this.gl = gl;

      this.texFormat = this._detectFloatFormat(gl);
      this.useFluidSim = Boolean(this.texFormat);

      this.quadVbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

      this.sparkVbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sparkVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.sparkData.byteLength, gl.DYNAMIC_DRAW);

      if (this.useFluidSim) {
        this.programs = {
          emitState: this._createProgram(FULLSCREEN_VERT, EMIT_STATE_FRAG),
          buoyancy: this._createProgram(FULLSCREEN_VERT, BUOYANCY_FRAG),
          curl: this._createProgram(FULLSCREEN_VERT, CURL_FRAG),
          vorticity: this._createProgram(FULLSCREEN_VERT, VORTICITY_FRAG),
          divergence: this._createProgram(FULLSCREEN_VERT, DIVERGENCE_FRAG),
          clearScale: this._createProgram(FULLSCREEN_VERT, CLEAR_SCALE_FRAG),
          pressure: this._createProgram(FULLSCREEN_VERT, PRESSURE_FRAG),
          gradSub: this._createProgram(FULLSCREEN_VERT, GRAD_SUB_FRAG),
          advect: this._createProgram(FULLSCREEN_VERT, ADVECT_FRAG),
          maccormack: this._createProgram(FULLSCREEN_VERT, MACCORMACK_FRAG),
          combustion: this._createProgram(FULLSCREEN_VERT, COMBUSTION_FRAG),
          lightEmit: this._createProgram(FULLSCREEN_VERT, LIGHT_EMIT_FRAG),
          blur: this._createProgram(FULLSCREEN_VERT, BLUR_FRAG),
          display: this._createProgram(FULLSCREEN_VERT, DISPLAY_FRAG),
          sparks: this._createProgram(SPARK_VERT, SPARK_FRAG),
        };
      } else {
        this.programs = {
          fallback: this._createProgram(FULLSCREEN_VERT, FALLBACK_FIRE_FRAG),
          sparks: this._createProgram(SPARK_VERT, SPARK_FRAG),
        };
      }

      this.resize();
    }

    _detectFloatFormat(gl) {
      const candidates = [];
      if (this.isWebGL2) {
        const extFloat = gl.getExtension('EXT_color_buffer_float');
        const extHalf = gl.getExtension('EXT_color_buffer_half_float');
        gl.getExtension('OES_texture_float_linear');
        if (extFloat || extHalf) {
          candidates.push({
            internalFormat: gl.RGBA16F,
            format: gl.RGBA,
            type: gl.HALF_FLOAT,
            filter: gl.LINEAR,
          });
        }
        if (extFloat) {
          candidates.push({
            internalFormat: gl.RGBA32F,
            format: gl.RGBA,
            type: gl.FLOAT,
            filter: gl.LINEAR,
          });
        }
      } else {
        const extHalf = gl.getExtension('OES_texture_half_float');
        const extHalfLin = gl.getExtension('OES_texture_half_float_linear');
        if (extHalf) {
          candidates.push({
            internalFormat: gl.RGBA,
            format: gl.RGBA,
            type: extHalf.HALF_FLOAT_OES,
            filter: extHalfLin ? gl.LINEAR : gl.NEAREST,
          });
        }
      }

      for (const cfg of candidates) {
        if (this._testRenderTarget(gl, cfg)) {
          return cfg;
        }
      }
      return null;
    }

    _testRenderTarget(gl, cfg) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, cfg.filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, cfg.filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, cfg.internalFormat, 4, 4, 0, cfg.format, cfg.type, null);

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      return status === gl.FRAMEBUFFER_COMPLETE;
    }

    _compileShader(type, source) {
      const gl = this.gl;
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.error('Shader compile error:', gl.getShaderInfoLog(shader));
      }
      return shader;
    }

    _createProgram(vsSrc, fsSrc) {
      const gl = this.gl;
      const vs = this._compileShader(gl.VERTEX_SHADER, vsSrc);
      const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSrc);
      const program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.error('Program link error:', gl.getProgramInfoLog(program));
      }
      gl.deleteShader(vs);
      gl.deleteShader(fs);

      const uniforms = {};
      const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < count; i++) {
        const info = gl.getActiveUniform(program, i);
        if (info) uniforms[info.name] = gl.getUniformLocation(program, info.name);
      }
      const attribs = {};
      const aCount = gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES);
      for (let i = 0; i < aCount; i++) {
        const info = gl.getActiveAttrib(program, i);
        if (info) attribs[info.name] = gl.getAttribLocation(program, info.name);
      }
      return { program, uniforms, attribs };
    }

    _createFBO(w, h) {
      const gl = this.gl;
      const cfg = this.texFormat;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, cfg.filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, cfg.filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, cfg.internalFormat, w, h, 0, cfg.format, cfg.type, null);

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      return { tex, fbo, width: w, height: h };
    }

    _createDoubleFBO(w, h) {
      let a = this._createFBO(w, h);
      let b = this._createFBO(w, h);
      return {
        get read() { return a; },
        get write() { return b; },
        swap() { const tmp = a; a = b; b = tmp; },
        destroy(gl) {
          gl.deleteFramebuffer(a.fbo);
          gl.deleteTexture(a.tex);
          gl.deleteFramebuffer(b.fbo);
          gl.deleteTexture(b.tex);
        },
      };
    }

    _destroyFBOs() {
      const gl = this.gl;
      if (!gl || !this.fbos) return;
      this.fbos.velocity.destroy(gl);
      this.fbos.state.destroy(gl);
      this.fbos.pressure.destroy(gl);
      for (const single of [this.fbos.curl, this.fbos.divergence, this.fbos.phiHat]) {
        gl.deleteFramebuffer(single.fbo);
        gl.deleteTexture(single.tex);
      }
      this.fbos = null;
    }

    _destroyScatterFBOs() {
      const gl = this.gl;
      if (!gl || !this.scatterFbos) return;
      for (const lvl of this.scatterFbos) {
        lvl.a && (gl.deleteFramebuffer(lvl.a.fbo), gl.deleteTexture(lvl.a.tex));
        lvl.b && (gl.deleteFramebuffer(lvl.b.fbo), gl.deleteTexture(lvl.b.tex));
      }
      this.scatterFbos = null;
    }

    _initFBOs() {
      this._destroyFBOs();
      if (!this.useFluidSim || !this.gl) return;
      const w = this.simW;
      const h = this.simH;
      this.fbos = {
        velocity: this._createDoubleFBO(w, h),
        state: this._createDoubleFBO(w, h),
        pressure: this._createDoubleFBO(w, h),
        curl: this._createFBO(w, h),
        divergence: this._createFBO(w, h),
        phiHat: this._createFBO(w, h),
      };
      this._warmupFluid();
    }

    // 4-level physical light-scattering pyramid (1/4, 1/8, 1/16, 1/32 viewport res)
    _initScatterFBOs() {
      this._destroyScatterFBOs();
      if (!this.useFluidSim || !this.gl) return;

      const baseW = Math.min(260, Math.max(64, Math.round(this.width / 4)));
      const baseH = Math.min(480, Math.max(64, Math.round(this.height / 4)));
      this.scatterW = baseW;
      this.scatterH = baseH;

      this.scatterFbos = [];
      let w = baseW;
      let h = baseH;
      for (let i = 0; i < 4; i++) {
        this.scatterFbos.push({
          a: this._createFBO(w, h),
          b: this._createFBO(w, h),
        });
        w = Math.max(12, Math.round(w / 2));
        h = Math.max(12, Math.round(h / 2));
      }
    }

    _stepPinkNoises(simDt) {
      for (let i = 0; i < 5; i++) {
        this.jetVals[i] = this.jetPinks[i].step(simDt);
      }
      this.breezeVal = (this.breezePink.step(simDt) - 0.5) * 2.0;
      this.masterPink.step(simDt);

      // Compute physical 1/f surge signal in [0, 1]
      const raw = (this.masterPink.value - 0.24) / 0.52;
      const clamped = Math.max(0.0, Math.min(1.0, raw));
      const surge = clamped * clamped * (3.0 - 2.0 * clamped);

      // Spread between minBrightness and maxBrightness physically controls the dynamic swing
      // of wood-gas pyrolysis & ember pulsing (zero artificial background/camera gain pumping!)
      const spread = Math.max(0.0, this.maxBrightness - this.minBrightness);
      const normSpread = Math.min(1.0, spread / Math.max(0.08, this.maxBrightness));

      // When min ~= max: steady combustion (~1.0); when min << max: deep calm lulls to bright flares
      const floorRatio = 1.0 - 0.68 * normSpread;
      const peakRatio = 1.0 + 0.34 * normSpread;
      this.fuelSwing = floorRatio + (peakRatio - floorRatio) * surge;
      this.jetVariance = 0.25 + 0.75 * normSpread;

      // Track physical combustion surge gently for coal/ember glow coupling
      this.delayedSurge += (surge - this.delayedSurge) * Math.min(1.0, simDt * 4.5);
    }

    _warmupFluid() {
      if (!this.useFluidSim || !this.fbos) return;
      const gl = this.gl;
      gl.disable(gl.BLEND);
      const effInt = this.intensity * this.fadeIntensityMul;
      const stepDt = 0.022;
      for (let i = 0; i < 110; i++) {
        this.time += stepDt;
        this._stepPinkNoises(stepDt);
        this._stepFluid(stepDt, effInt, 12);
      }
    }

    _computeAnchorY(dist) {
      const t = Math.max(0.0, Math.min(1.0, (dist - 0.30) / 3.40));
      return 0.045 + 0.245 * Math.pow(t, 0.72);
    }

    resize() {
      if (!this.gl) return;
      const rect = this.canvas.getBoundingClientRect();
      const cssW = Math.max(1, rect.width || window.innerWidth);
      const cssH = Math.max(1, rect.height || window.innerHeight);

      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.width = Math.round(cssW * this.dpr);
      this.height = Math.round(cssH * this.dpr);
      this.aspect = cssW / cssH;

      this.canvas.width = this.width;
      this.canvas.height = this.height;

      this.fireHalfW = Math.min(0.35, 0.30 / Math.max(this.aspect, 0.45));
      this.baseY = 0.085;
      this.anchorY = this._computeAnchorY(this.cameraDist);

      let nextW, nextH;
      if (this.aspect < 1) {
        nextH = 304;
        nextW = Math.max(112, Math.round(nextH * this.aspect));
      } else {
        nextW = 312;
        nextH = Math.max(128, Math.round(nextW / this.aspect));
      }

      if (!this.fbos || Math.abs(nextW - this.simW) > 6 || Math.abs(nextH - this.simH) > 6) {
        this.simW = nextW;
        this.simH = nextH;
        this._initFBOs();
      }

      const targetScW = Math.min(260, Math.max(64, Math.round(this.width / 4)));
      const targetScH = Math.min(480, Math.max(64, Math.round(this.height / 4)));
      if (!this.scatterFbos || Math.abs(targetScW - this.scatterW) > 8 || Math.abs(targetScH - this.scatterH) > 8) {
        this._initScatterFBOs();
      }
    }

    // --- Public Configuration API ---

    setColor(hex) {
      this.baseColor = hexToRgb(hex);
      const dr = this.baseColor[0] - 1.0;
      const dg = this.baseColor[1] - 0.415;
      const db = this.baseColor[2] - 0.078;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      this.isNaturalColor = Math.max(0.0, 1.0 - dist * 5.0);
    }

    setIntensity(value) {
      this.intensity = Math.max(0.01, Math.min(1.5, value));
    }

    setTimeScale(scale) {
      this.timeScale = Math.max(0.05, Math.min(8.0, scale));
    }

    setCameraDistance(dist) {
      this.targetCameraDist = Math.max(0.25, Math.min(4.0, dist));
    }

    setBrightnessRange(minVal, maxVal) {
      this.minBrightness = Math.max(0.0, Math.min(1.5, minVal));
      this.maxBrightness = Math.max(this.minBrightness, Math.min(1.5, maxVal));
    }

    setFadeProgress(progress01) {
      const p = Math.max(0.0, Math.min(1.0, progress01));
      const remain = 1.0 - p;
      this.fadeIntensityMul = Math.pow(remain, 0.92);
      this.fadeEmberMul = Math.pow(remain, 0.45);
      this.fadeBrightnessMul = remain <= 0.0001 ? 0.0 : Math.pow(remain, 1.15);
    }

    screenToSimUv(screenX, screenY) {
      return [
        (screenX - 0.5) * this.cameraDist + 0.5,
        (screenY - this.anchorY) * this.cameraDist + this.baseY,
      ];
    }

    setTouch(active, screenX, screenY, velScreenX, velScreenY) {
      this.touchActive = active;
      if (active) {
        const [sx, sy] = this.screenToSimUv(screenX, screenY);
        this.touchPos[0] = sx;
        this.touchPos[1] = sy;
        this.touchVel[0] = velScreenX * this.cameraDist;
        this.touchVel[1] = velScreenY * this.cameraDist;
      } else {
        this.touchVel[0] *= 0.5;
        this.touchVel[1] *= 0.5;
      }
    }

    setBreath(level, peak) {
      this.breathInputLevel = Math.max(0.0, Math.min(1.0, level || 0));
      this.breathInputPeak = Math.max(0.0, Math.min(1.0, peak || 0));
    }

    // Pop 1-3 bright sparks directly out of the glowing coal bed (synchronized with crackle audio!)
    popSparks(strength = 0.7) {
      if (this.fadeBrightnessMul <= 0.02) return;
      const count = strength > 0.8 ? 3 : (strength > 0.5 ? 2 : 1);
      let spawned = 0;
      for (let i = 0; i < this.sparkCount && spawned < count; i++) {
        const s = this.sparks[i];
        if (s.life >= 0.75 || i >= this.sparkCount - 12) {
          const fresh = this._spawnSpark(false);
          fresh.vx = (Math.random() - 0.5) * (0.24 + 0.22 * strength);
          fresh.vy = (0.34 + Math.random() * 0.36) * (0.75 + 0.55 * strength);
          fresh.size = 2.2 + Math.random() * 2.6 * strength;
          fresh.maxLife = 0.9 + Math.random() * 1.4;
          this.sparks[i] = fresh;
          spawned++;
        }
      }
    }

    getAudioState() {
      return {
        intensity: this.lastEffInt,
        emberHeat: this.lastEmberHeat,
        surge: this.delayedSurge,
        breeze: this.breezeVal + this.breathWind * 0.9,
        timeScale: this.timeScale,
        cameraDist: this.cameraDist,
        fadeMul: this.fadeBrightnessMul,
        breathBoost: this.breathOxygen,
      };
    }

    // --- Sparks / Embers Particle Physics ---

    _initSparks() {
      this.sparks = [];
      for (let i = 0; i < this.sparkCount; i++) {
        const s = this._spawnSpark(true);
        s.y += s.life * 0.45;
        this.sparks.push(s);
      }
    }

    _spawnSpark(randomLife) {
      const spread = (Math.random() - 0.5) * 1.45 * this.fireHalfW;
      const effInt = Math.min(1.5, this.intensity * this.fadeIntensityMul);
      return {
        x: 0.5 + spread * (0.30 + 0.70 * Math.random()),
        y: this.baseY + Math.random() * 0.06,
        vx: (Math.random() - 0.5) * 0.10,
        vy: (0.20 + Math.random() * 0.30) * (0.42 + 0.75 * effInt),
        life: randomLife ? Math.random() : 0.0,
        maxLife: 1.0 + Math.random() * 2.0,
        size: 1.8 + Math.random() * 2.9,
        phase: Math.random() * Math.PI * 2,
        wobble: 2.4 + Math.random() * 4.6,
      };
    }

    _updateSparks(simDt, effInt) {
      const normInt = Math.min(1.0, (effInt + this.breathOxygen * 0.45) / 1.1);
      const activeTarget = Math.floor(this.sparkCount * (0.14 + 0.86 * normInt));
      const breeze = this.breezeVal * 0.11;

      for (let i = 0; i < this.sparkCount; i++) {
        const s = this.sparks[i];
        s.life += simDt / s.maxLife;

        if (s.life >= 1.0 || s.y > 1.8 || s.x < -0.6 || s.x > 1.6) {
          if (i < activeTarget && effInt > 0.02 && Math.random() < 0.32 + 0.68 * normInt) {
            this.sparks[i] = this._spawnSpark(false);
          } else {
            s.life = 1.0;
          }
        } else {
          const gustAmp = 0.12 + 0.28 * this.breathWind;
          const turbX = Math.sin(this.time * s.wobble + s.phase + s.y * 14.0) * gustAmp;
          s.vx += (breeze + turbX - s.vx * 1.7) * simDt;
          s.vy += ((0.20 + 0.24 * Math.min(effInt, 1.3) + 0.34 * this.breathWind) - s.vy * 0.9) * simDt;

          if (this.touchActive) {
            const dx = (s.x - this.touchPos[0]) * this.aspect;
            const dy = s.y - this.touchPos[1];
            const w = Math.exp(-(dx * dx + dy * dy) * 55.0);
            s.vx += this.touchVel[0] * 0.0007 * w;
            s.vy += this.touchVel[1] * 0.0007 * w;
          }

          s.x += s.vx * simDt;
          s.y += s.vy * simDt;
        }

        const alive = s.life < 1.0 && i < activeTarget;
        const fadeIn = Math.min(1.0, s.life * 7.0);
        const fadeOut = Math.max(0.0, 1.0 - s.life);
        const flicker = 0.62 + 0.38 * Math.sin(this.time * 22.0 + s.phase * 5.0);
        const alpha = alive ? fadeIn * Math.pow(fadeOut, 1.2) * flicker * (0.45 + 0.55 * normInt) : 0.0;
        const heat = Math.max(0.0, 1.0 - s.life * 1.15);

        const off = i * 5;
        this.sparkData[off] = s.x;
        this.sparkData[off + 1] = s.y;
        this.sparkData[off + 2] = s.size * (0.65 + 0.5 * fadeOut);
        this.sparkData[off + 3] = heat;
        this.sparkData[off + 4] = alpha;
      }
    }

    // Steady physical camera exposure ceiling (no fake oscillating multiplier!)
    // All flickering light comes purely from the central simulated flame & its physical air scatter.
    _computeCameraExposure() {
      return this.maxBrightness * this.fadeBrightnessMul;
    }

    // --- GPU Draw Helpers ---

    _bindQuad(prog) {
      const gl = this.gl;
      gl.useProgram(prog.program);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      const loc = prog.attribs.aPos;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    }

    _bindTex(unit, tex, uniformLoc) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(uniformLoc, unit);
    }

    _blit(targetFbo) {
      const gl = this.gl;
      if (targetFbo) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo.fbo);
        gl.viewport(0, 0, targetFbo.width, targetFbo.height);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.width, this.height);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // --- Main Frame Step & Render ---

    stepAndRender(rawDt) {
      const gl = this.gl;
      if (!gl || this.contextLost) return;

      const realDt = Math.min(Math.max(rawDt, 0.001), 0.033);

      this.cameraDist += (this.targetCameraDist - this.cameraDist) * Math.min(1.0, realDt * 12.0);
      this.anchorY = this._computeAnchorY(this.cameraDist);

      // Physical breath response:
      // - breathWind responds immediately to blowing air (turbulent swirling & flicker)
      // - breathOxygen surges rapidly & lingers warmly ~1.8s like blowing oxygen onto real coals!
      const windRate = this.breathInputPeak > this.breathWind ? 18.0 : 5.2;
      this.breathWind += (this.breathInputPeak - this.breathWind) * Math.min(1.0, realDt * windRate);

      const oxyTarget = Math.min(1.0, this.breathInputLevel * 1.25);
      const oxyRate = oxyTarget > this.breathOxygen ? 6.5 : 0.72;
      this.breathOxygen += (oxyTarget - this.breathOxygen) * Math.min(1.0, realDt * oxyRate);

      const totalSimDt = realDt * 1.65 * this.timeScale * (1.0 + 0.42 * this.breathWind);

      const effInt = Math.min(1.65, (this.intensity + this.breathOxygen * 0.68) * this.fadeIntensityMul);
      this._stepPinkNoises(totalSimDt);
      const spread = Math.max(0.0, this.maxBrightness - this.minBrightness);
      const normSpread = Math.min(1.0, spread / Math.max(0.08, this.maxBrightness));
      const emberMod = 1.0 + (this.delayedSurge - 0.5) * 0.42 * normSpread;
      const emberHeat = ((0.30 + 0.70 * Math.min(this.intensity, 1.25)) * emberMod + this.breathOxygen * 0.85) * this.fadeEmberMul;

      this.lastEffInt = effInt;
      this.lastEmberHeat = emberHeat;

      const targetBright = this._computeCameraExposure();
      this.currentBrightness += (targetBright - this.currentBrightness) * Math.min(1.0, realDt * 12.0);

      if (this.fadeBrightnessMul <= 0.0001 && this.currentBrightness < 0.001) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.width, this.height);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        return;
      }

      gl.disable(gl.BLEND);

      if (this.useFluidSim && this.fbos && this.scatterFbos) {
        const maxSubDt = 0.028;
        const substeps = Math.min(6, Math.max(1, Math.ceil(totalSimDt / maxSubDt)));
        const subDt = Math.min(maxSubDt, totalSimDt / substeps);
        const jacobiIters = substeps >= 4 ? 8 : (substeps >= 2 ? 11 : 14);

        for (let s = 0; s < substeps; s++) {
          this.time += subDt;
          if (s > 0) this._stepPinkNoises(subDt);
          this._stepFluid(subDt, effInt, jacobiIters);
        }

        // Compute multi-scale physical light scattering strictly from actual flame emission
        this._computeOpticalScatter(emberHeat);
        this._renderFluidDisplay(emberHeat);
      } else {
        this.time += totalSimDt;
        this._renderFallback(effInt, emberHeat);
      }

      this._updateSparks(totalSimDt, effInt);
      this._renderSparks();

      this.touchVel[0] *= 0.82;
      this.touchVel[1] *= 0.82;
    }

    _stepFluid(dt, effInt, jacobiIters) {
      const gl = this.gl;
      const p = this.programs;
      const f = this.fbos;
      const tx = 1.0 / this.simW;
      const ty = 1.0 / this.simH;

      const clampedInt = Math.min(effInt, 1.65);
      const buoyancy = this.simH * (0.48 + 0.56 * clampedInt + 0.24 * this.breathWind);
      const curlStrength = 22.0 + 24.0 * Math.min(clampedInt, 1.35) + 28.0 * this.breathWind;
      const cooling = Math.max(0.68, 2.18 - 0.86 * clampedInt);

      // 1. Emit fuel & heat into state
      this._bindQuad(p.emitState);
      this._bindTex(0, f.state.read.tex, p.emitState.uniforms.uState);
      gl.uniform1f(p.emitState.uniforms.uTime, this.time);
      gl.uniform1f(p.emitState.uniforms.uDt, dt);
      gl.uniform1f(p.emitState.uniforms.uIntensity, effInt);
      gl.uniform1f(p.emitState.uniforms.uFireHalfW, this.fireHalfW);
      gl.uniform1f(p.emitState.uniforms.uBaseY, this.baseY);
      gl.uniform4f(
        p.emitState.uniforms.uJetNoise,
        this.jetVals[0],
        this.jetVals[1],
        this.jetVals[3],
        this.jetVals[4]
      );
      gl.uniform1f(p.emitState.uniforms.uJetCenter, this.jetVals[2]);
      gl.uniform1f(p.emitState.uniforms.uFuelSwing, this.fuelSwing);
      gl.uniform1f(p.emitState.uniforms.uJetVariance, this.jetVariance);
      gl.uniform2f(p.emitState.uniforms.uTouchPos, this.touchPos[0], this.touchPos[1]);
      gl.uniform2f(p.emitState.uniforms.uTouchVel, this.touchVel[0], this.touchVel[1]);
      gl.uniform1f(p.emitState.uniforms.uTouchActive, this.touchActive ? 1.0 : 0.0);
      gl.uniform1f(p.emitState.uniforms.uAspect, this.aspect);
      this._blit(f.state.write);
      f.state.swap();

      // 2. Buoyancy, entrainment, 1/f breeze & touch momentum
      this._bindQuad(p.buoyancy);
      this._bindTex(0, f.velocity.read.tex, p.buoyancy.uniforms.uVelocity);
      this._bindTex(1, f.state.read.tex, p.buoyancy.uniforms.uState);
      gl.uniform1f(p.buoyancy.uniforms.uTime, this.time);
      gl.uniform1f(p.buoyancy.uniforms.uDt, dt);
      gl.uniform1f(p.buoyancy.uniforms.uBuoyancy, buoyancy);
      gl.uniform1f(p.buoyancy.uniforms.uIntensity, effInt);
      gl.uniform1f(p.buoyancy.uniforms.uFireHalfW, this.fireHalfW);
      gl.uniform1f(p.buoyancy.uniforms.uBaseY, this.baseY);
      gl.uniform1f(p.buoyancy.uniforms.uBreeze, this.breezeVal);
      gl.uniform1f(p.buoyancy.uniforms.uBreathTurb, this.breathWind);
      gl.uniform2f(p.buoyancy.uniforms.uTouchPos, this.touchPos[0], this.touchPos[1]);
      gl.uniform2f(p.buoyancy.uniforms.uTouchVel, this.touchVel[0], this.touchVel[1]);
      gl.uniform1f(p.buoyancy.uniforms.uTouchActive, this.touchActive ? 1.0 : 0.0);
      gl.uniform1f(p.buoyancy.uniforms.uAspect, this.aspect);
      this._blit(f.velocity.write);
      f.velocity.swap();

      // 3. Curl
      this._bindQuad(p.curl);
      this._bindTex(0, f.velocity.read.tex, p.curl.uniforms.uVelocity);
      gl.uniform2f(p.curl.uniforms.uTexel, tx, ty);
      this._blit(f.curl);

      // 4. Vorticity confinement
      this._bindQuad(p.vorticity);
      this._bindTex(0, f.velocity.read.tex, p.vorticity.uniforms.uVelocity);
      this._bindTex(1, f.curl.tex, p.vorticity.uniforms.uCurl);
      this._bindTex(2, f.state.read.tex, p.vorticity.uniforms.uState);
      gl.uniform2f(p.vorticity.uniforms.uTexel, tx, ty);
      gl.uniform1f(p.vorticity.uniforms.uCurlStrength, curlStrength);
      gl.uniform1f(p.vorticity.uniforms.uDt, dt);
      this._blit(f.velocity.write);
      f.velocity.swap();

      // 5. Divergence
      this._bindQuad(p.divergence);
      this._bindTex(0, f.velocity.read.tex, p.divergence.uniforms.uVelocity);
      gl.uniform2f(p.divergence.uniforms.uTexel, tx, ty);
      this._blit(f.divergence);

      // 6. Warm-start pressure
      this._bindQuad(p.clearScale);
      this._bindTex(0, f.pressure.read.tex, p.clearScale.uniforms.uTex);
      gl.uniform1f(p.clearScale.uniforms.uScale, 0.80);
      this._blit(f.pressure.write);
      f.pressure.swap();

      // 7. Jacobi pressure solver
      this._bindQuad(p.pressure);
      this._bindTex(1, f.divergence.tex, p.pressure.uniforms.uDivergence);
      gl.uniform2f(p.pressure.uniforms.uTexel, tx, ty);
      for (let i = 0; i < jacobiIters; i++) {
        this._bindTex(0, f.pressure.read.tex, p.pressure.uniforms.uPressure);
        this._blit(f.pressure.write);
        f.pressure.swap();
      }

      // 8. Subtract pressure gradient
      this._bindQuad(p.gradSub);
      this._bindTex(0, f.pressure.read.tex, p.gradSub.uniforms.uPressure);
      this._bindTex(1, f.velocity.read.tex, p.gradSub.uniforms.uVelocity);
      gl.uniform2f(p.gradSub.uniforms.uTexel, tx, ty);
      this._blit(f.velocity.write);
      f.velocity.swap();

      // 9a. Advect velocity
      this._bindQuad(p.advect);
      this._bindTex(0, f.velocity.read.tex, p.advect.uniforms.uVelocity);
      this._bindTex(1, f.velocity.read.tex, p.advect.uniforms.uSource);
      gl.uniform2f(p.advect.uniforms.uTexel, tx, ty);
      gl.uniform1f(p.advect.uniforms.uDt, dt);
      gl.uniform1f(p.advect.uniforms.uDissipation, 0.990);
      this._blit(f.velocity.write);
      f.velocity.swap();

      // 9b. Advect state (Clamped MacCormack)
      this._bindQuad(p.advect);
      this._bindTex(0, f.velocity.read.tex, p.advect.uniforms.uVelocity);
      this._bindTex(1, f.state.read.tex, p.advect.uniforms.uSource);
      gl.uniform2f(p.advect.uniforms.uTexel, tx, ty);
      gl.uniform1f(p.advect.uniforms.uDt, dt);
      gl.uniform1f(p.advect.uniforms.uDissipation, 1.0);
      this._blit(f.phiHat);

      this._bindQuad(p.maccormack);
      this._bindTex(0, f.velocity.read.tex, p.maccormack.uniforms.uVelocity);
      this._bindTex(1, f.state.read.tex, p.maccormack.uniforms.uPhiN);
      this._bindTex(2, f.phiHat.tex, p.maccormack.uniforms.uPhiHat);
      gl.uniform2f(p.maccormack.uniforms.uTexel, tx, ty);
      gl.uniform1f(p.maccormack.uniforms.uDt, dt);
      this._blit(f.state.write);
      f.state.swap();

      // 10. Combustion & Radiative Cooling
      this._bindQuad(p.combustion);
      this._bindTex(0, f.state.read.tex, p.combustion.uniforms.uState);
      gl.uniform1f(p.combustion.uniforms.uDt, dt);
      gl.uniform1f(p.combustion.uniforms.uCooling, cooling);
      this._blit(f.state.write);
      f.state.swap();
    }

    // Physically scatter the actual emitted flame & ember radiance through 4 optical scales
    _computeOpticalScatter(emberHeat) {
      const gl = this.gl;
      const p = this.programs;
      const sc = this.scatterFbos;

      // 1. Extract pure HDR emitted light from the simulated fire & coals into Level 0
      this._bindQuad(p.lightEmit);
      this._bindTex(0, this.fbos.state.read.tex, p.lightEmit.uniforms.uState);
      gl.uniform1f(p.lightEmit.uniforms.uTime, this.time);
      gl.uniform1f(p.lightEmit.uniforms.uAspect, this.aspect);
      gl.uniform1f(p.lightEmit.uniforms.uFireHalfW, this.fireHalfW);
      gl.uniform1f(p.lightEmit.uniforms.uBaseY, this.baseY);
      gl.uniform1f(p.lightEmit.uniforms.uCameraDist, this.cameraDist);
      gl.uniform1f(p.lightEmit.uniforms.uAnchorY, this.anchorY);
      gl.uniform3f(p.lightEmit.uniforms.uBaseColor, this.baseColor[0], this.baseColor[1], this.baseColor[2]);
      gl.uniform1f(p.lightEmit.uniforms.uIsNatural, this.isNaturalColor);
      gl.uniform1f(p.lightEmit.uniforms.uEmberHeat, emberHeat);
      gl.uniform1f(p.lightEmit.uniforms.uEncodeScale, 1.0);
      this._blit(sc[0].a);

      // 2. Separable Gaussian cascade across 4 physical scales (near bloom -> mid haze -> wide night fog)
      this._bindQuad(p.blur);
      for (let i = 0; i < 4; i++) {
        const cur = sc[i];
        const srcTex = i === 0 ? cur.a.tex : sc[i - 1].a.tex;
        const spread = i === 0 ? 1.2 : (i === 1 ? 1.45 : 1.7);

        // Horizontal blur into cur.b
        this._bindTex(0, srcTex, p.blur.uniforms.uTex);
        gl.uniform2f(p.blur.uniforms.uDir, (1.0 / cur.a.width) * spread, 0.0);
        this._blit(cur.b);

        // Vertical blur into cur.a
        this._bindTex(0, cur.b.tex, p.blur.uniforms.uTex);
        gl.uniform2f(p.blur.uniforms.uDir, 0.0, (1.0 / cur.a.height) * spread);
        this._blit(cur.a);
      }
    }

    _renderFluidDisplay(emberHeat) {
      const gl = this.gl;
      const p = this.programs.display;
      const f = this.fbos;
      const sc = this.scatterFbos;

      this._bindQuad(p);
      this._bindTex(0, f.state.read.tex, p.uniforms.uState);
      this._bindTex(1, f.velocity.read.tex, p.uniforms.uVelocity);
      this._bindTex(2, sc[0].a.tex, p.uniforms.uScatter0);
      this._bindTex(3, sc[1].a.tex, p.uniforms.uScatter1);
      this._bindTex(4, sc[2].a.tex, p.uniforms.uScatter2);
      this._bindTex(5, sc[3].a.tex, p.uniforms.uScatter3);
      gl.uniform2f(p.uniforms.uSimTexel, 1.0 / this.simW, 1.0 / this.simH);
      gl.uniform1f(p.uniforms.uTime, this.time);
      gl.uniform1f(p.uniforms.uAspect, this.aspect);
      gl.uniform1f(p.uniforms.uFireHalfW, this.fireHalfW);
      gl.uniform1f(p.uniforms.uBaseY, this.baseY);
      gl.uniform1f(p.uniforms.uCameraDist, this.cameraDist);
      gl.uniform1f(p.uniforms.uAnchorY, this.anchorY);
      gl.uniform3f(p.uniforms.uBaseColor, this.baseColor[0], this.baseColor[1], this.baseColor[2]);
      gl.uniform1f(p.uniforms.uIsNatural, this.isNaturalColor);
      gl.uniform1f(p.uniforms.uBrightness, this.currentBrightness);
      gl.uniform1f(p.uniforms.uEmberHeat, emberHeat);
      gl.uniform1f(p.uniforms.uDecodeScale, 1.0);
      this._blit(null);
    }

    _renderFallback(effInt, emberHeat) {
      const gl = this.gl;
      const p = this.programs.fallback;

      this._bindQuad(p);
      gl.uniform1f(p.uniforms.uTime, this.time);
      gl.uniform1f(p.uniforms.uAspect, this.aspect);
      gl.uniform1f(p.uniforms.uFireHalfW, this.fireHalfW);
      gl.uniform1f(p.uniforms.uBaseY, this.baseY);
      gl.uniform1f(p.uniforms.uCameraDist, this.cameraDist);
      gl.uniform1f(p.uniforms.uAnchorY, this.anchorY);
      gl.uniform3f(p.uniforms.uBaseColor, this.baseColor[0], this.baseColor[1], this.baseColor[2]);
      gl.uniform1f(p.uniforms.uIsNatural, this.isNaturalColor);
      gl.uniform1f(p.uniforms.uBrightness, this.currentBrightness);
      gl.uniform1f(p.uniforms.uEmberHeat, emberHeat);
      gl.uniform1f(p.uniforms.uIntensity, effInt);
      gl.uniform1f(p.uniforms.uBreeze, this.breezeVal);
      gl.uniform2f(p.uniforms.uTouchPos, this.touchPos[0], this.touchPos[1]);
      gl.uniform2f(p.uniforms.uTouchVel, this.touchVel[0], this.touchVel[1]);
      gl.uniform1f(p.uniforms.uTouchActive, this.touchActive ? 1.0 : 0.0);
      this._blit(null);
    }

    _renderSparks() {
      const gl = this.gl;
      const p = this.programs.sparks;
      if (!p) return;

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);

      gl.useProgram(p.program);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.sparkVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.sparkData);

      const stride = 5 * 4;
      gl.enableVertexAttribArray(p.attribs.aPos);
      gl.vertexAttribPointer(p.attribs.aPos, 2, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(p.attribs.aSize);
      gl.vertexAttribPointer(p.attribs.aSize, 1, gl.FLOAT, false, stride, 8);
      gl.enableVertexAttribArray(p.attribs.aHeat);
      gl.vertexAttribPointer(p.attribs.aHeat, 1, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(p.attribs.aAlpha);
      gl.vertexAttribPointer(p.attribs.aAlpha, 1, gl.FLOAT, false, stride, 16);

      gl.uniform1f(p.uniforms.uDpr, this.dpr);
      gl.uniform1f(p.uniforms.uCameraDist, this.cameraDist);
      gl.uniform1f(p.uniforms.uAnchorY, this.anchorY);
      gl.uniform1f(p.uniforms.uBaseY, this.baseY);
      gl.uniform3f(p.uniforms.uBaseColor, this.baseColor[0], this.baseColor[1], this.baseColor[2]);
      gl.uniform1f(p.uniforms.uIsNatural, this.isNaturalColor);
      gl.uniform1f(p.uniforms.uBrightness, this.currentBrightness);

      gl.drawArrays(gl.POINTS, 0, this.sparkCount);
      gl.disableVertexAttribArray(p.attribs.aSize);
      gl.disableVertexAttribArray(p.attribs.aHeat);
      gl.disableVertexAttribArray(p.attribs.aAlpha);
      gl.disable(gl.BLEND);
    }
  }

  global.FireSimulation = FireSimulation;
})(window);
