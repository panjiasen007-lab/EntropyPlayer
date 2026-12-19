/**
 * 全屏「星际漫游」动态背景。
 *
 * 移植自程序化星空演示：每 14–18 秒切换到下一个随机场景，
 * 两个场景交叉淡入淡出，并叠加一次克制的跃迁光轨。
 * 全部使用 2D Canvas 以单色线条绘制，深色主题为白线、浅色主题为黑线，
 * 与黑白极简风格一致；页面内容通过 CSS 透明化浮在它上面。
 */

type Vec = [number, number, number, number];
type Point = [number, number, number, number];

/** 批量绘制的画笔：按透明度分桶，减少 Canvas 状态切换。 */
interface Painter {
  line(a: Point | null, b: Point | null, alpha: number, width?: number): void;
  dot(x: number, y: number, size: number, alpha: number): void;
  flush(): void;
}

interface Scene {
  draw(age: number, dt: number, painter: Painter): void;
}

interface SceneDef {
  label: string;
  make(): Scene;
}

interface SceneApi {
  W: number;
  H: number;
  FOCAL: number;
  ctx: CanvasRenderingContext2D;
  ink: string;
  bg: string;
  pr(x: number, y: number, z: number): Point | null;
  ry(x: number, z: number, a: number): [number, number];
  rx(y: number, z: number, a: number): [number, number];
  rz(x: number, y: number, a: number): [number, number];
  rnd(a: number, b: number): number;
  clamp(v: number, a: number, b: number): number;
  gauss(): number;
}

const DEG = Math.PI / 180;
const rnd = (a: number, b: number): number => b + Math.random() * (a - b);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const gauss = (): number => {
  let u = 0;
  let v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

/** 点在相机空间中的投影；z 太近时返回 null。 */
function project(
  env: { W: number; H: number; FOCAL: number },
  x: number,
  y: number,
  z: number,
): Point | null {
  if (z <= 4) return null;
  const s = env.FOCAL / z;
  return [env.W * 0.5 + x * s, env.H * 0.5 + y * s, z, s];
}

/** 创建画笔：把线段与点按透明度分桶后一次性绘制。 */
function createPainter(ctx: CanvasRenderingContext2D, ink: string): Painter {
  const lines = new Map<string, number[]>();
  const dots = new Map<number, number[]>();
  const bucket = (a: number): number => Math.max(1, Math.round(a * 12));
  return {
    line(a, b, alpha, width = 1) {
      if (!a || !b || alpha <= 0.01) return;
      const key = `${bucket(alpha)}_${width}`;
      const list = lines.get(key);
      if (list) list.push(a[0], a[1], b[0], b[1]);
      else lines.set(key, [a[0], a[1], b[0], b[1]]);
    },
    dot(x, y, size, alpha) {
      if (alpha <= 0.01) return;
      const key = bucket(alpha);
      const list = dots.get(key);
      if (list) list.push(x, y, size);
      else dots.set(key, [x, y, size]);
    },
    flush() {
      ctx.lineCap = 'round';
      lines.forEach((points, key) => {
        const [alpha, width] = key.split('_');
        ctx.strokeStyle = `rgba(${ink},${Number(alpha) / 12})`;
        ctx.lineWidth = Number(width);
        ctx.beginPath();
        for (let i = 0; i < points.length; i += 4) {
          ctx.moveTo(points[i], points[i + 1]);
          ctx.lineTo(points[i + 2], points[i + 3]);
        }
        ctx.stroke();
      });
      dots.forEach((points, alpha) => {
        ctx.fillStyle = `rgba(${ink},${alpha / 12})`;
        for (let i = 0; i < points.length; i += 3) {
          const size = points[i + 2];
          ctx.fillRect(points[i] - size / 2, points[i + 1] - size / 2, size, size);
        }
      });
    },
  };
}

/* ============================ 场景定义 ============================ */

/** 曲速航行：星点向镜头飞驰，偶发加速。 */
function warpScene(api: SceneApi): SceneDef {
  return {
    label: '曲速航行',
    make() {
      const stars: Vec[] = [];
      for (let i = 0; i < 420; i += 1) {
        stars.push([rnd(-760, 760), rnd(-520, 520), rnd(20, 1200), rnd(0.35, 1)]);
      }
      let boost = 0;
      return {
        draw(age, dt, painter) {
          const { ctx, W, H, ink } = api;
          void age;
          if (Math.random() < 0.004) boost = 1;
          boost *= 0.12 ** dt;
          const speed = (250 + boost * 1700) * dt;
          for (const star of stars) {
            star[2] -= speed * (0.55 + star[3]);
            if (star[2] < 10) {
              star[2] = 1200;
              star[0] = rnd(-760, 760);
              star[1] = rnd(-520, 520);
            }
            const head = api.pr(star[0], star[1], star[2]);
            const tail = api.pr(star[0], star[1], star[2] + speed * 2.2);
            if (!head || !tail) continue;
            const alpha = clamp((1 - star[2] / 1200) * 0.85 * star[3] + 0.04, 0.02, 0.95);
            painter.line(head, tail, alpha, star[3] > 0.8 ? 1.5 : 0.8);
          }
          ctx.fillStyle = `rgba(${ink},${0.5 + boost * 0.5})`;
          ctx.fillRect(W / 2 - 2, H / 2 - 2, 4, 4);
        },
      };
    },
  };
}

/** 星云漂移：高斯点云组成的云团缓缓后移自转。 */
function nebulaScene(api: SceneApi): SceneDef {
  return {
    label: '星云漂移',
    make() {
      const clouds: {
        pts: Vec[];
        cx: number;
        cy: number;
        cz: number;
        spin: number;
        tilt: number;
      }[] = [];
      const count = 3 + ((Math.random() * 3) | 0);
      for (let i = 0; i < count; i += 1) {
        const pts: Vec[] = [];
        const spreadX = rnd(80, 210);
        const spreadY = rnd(55, 150);
        const spreadZ = rnd(80, 210);
        const n = 140 + ((Math.random() * 120) | 0);
        for (let j = 0; j < n; j += 1) {
          pts.push([gauss() * spreadX, gauss() * spreadY, gauss() * spreadZ, rnd(1, 2.2)]);
        }
        clouds.push({
          pts,
          cx: rnd(-280, 280),
          cy: rnd(-160, 160),
          cz: rnd(260, 940),
          spin: rnd(-0.14, 0.14),
          tilt: rnd(-0.6, 0.6),
        });
      }
      return {
        draw(age, dt, painter) {
          for (const cloud of clouds) {
            cloud.cz -= 22 * dt;
            if (cloud.cz < 190) cloud.cz = 940;
            for (const point of cloud.pts) {
              const xy = api.ry(point[0], point[2], age * cloud.spin);
              const yz = api.rx(point[1], xy[1], cloud.tilt);
              const q = api.pr(xy[0] + cloud.cx, yz[0] + cloud.cy, yz[1] + cloud.cz);
              if (!q) continue;
              const alpha = clamp((1 - (yz[1] + cloud.cz) / 1100) * 0.3, 0.015, 0.3);
              painter.dot(q[0], q[1], point[3], alpha);
            }
          }
        },
      };
    },
  };
}

/** 行星掠过：经纬线球体从远处推进，可有行星环与卫星。 */
function planetScene(api: SceneApi): SceneDef {
  return {
    label: '行星掠过',
    make() {
      const R = rnd(150, 235);
      const tilt = rnd(-0.45, 0.45);
      const phase = rnd(0, Math.PI * 2);
      const spin = rnd(0.12, 0.3);
      const withRing = Math.random() < 0.55;
      const ringTilt = rnd(0.25, 0.8);
      const ringSpin = rnd(-0.2, 0.2);
      const moonAngle = rnd(0, Math.PI * 2);
      const moonRadius = R * rnd(1.6, 2.4);
      const buildLines = (rotate: number): Point[][] => {
        const out: Point[][] = [];
        for (let lat = -75; lat <= 75; lat += 15) {
          const pts: Point[] = [];
          for (let lon = 0; lon <= 360; lon += 6) {
            const la = lat * DEG;
            const lo = lon * DEG;
            const x = R * Math.cos(la) * Math.cos(lo);
            const y = R * Math.sin(la);
            const z = R * Math.cos(la) * Math.sin(lo);
            const a = api.ry(x, z, rotate);
            const b = api.rx(y, a[1], tilt);
            pts.push([b[0], b[1], a[0], a[1]]);
          }
          out.push(pts);
        }
        for (let lon = 0; lon < 360; lon += 20) {
          const pts: Point[] = [];
          for (let lat = -90; lat <= 90; lat += 6) {
            const la = lat * DEG;
            const lo = lon * DEG;
            const x = R * Math.cos(la) * Math.cos(lo);
            const y = R * Math.sin(la);
            const z = R * Math.cos(la) * Math.sin(lo);
            const a = api.ry(x, z, rotate);
            const b = api.rx(y, a[1], tilt);
            pts.push([b[0], b[1], a[0], a[1]]);
          }
          out.push(pts);
        }
        return out;
      };
      return {
        draw(age, dt, painter) {
          const { ctx, ink, bg } = api;
          void dt;
          const cz = 760 - 390 * clamp(age / 10, 0, 1) + 90 * clamp((age - 12) / 8, 0, 1);
          const set = buildLines(phase + age * spin);
          // 背面暗线
          for (const pts of set) {
            for (let i = 1; i < pts.length; i += 1) {
              const p = pts[i - 1];
              const q = pts[i];
              if (!(p[3] < 0 && q[3] < 0)) continue;
              painter.line(
                api.pr(p[0], p[1], p[2] + cz),
                api.pr(q[0], q[1], q[2] + cz),
                0.055,
              );
            }
          }
          // 遮挡圆盘：用背景色盖住背面线条
          const center = api.pr(0, 0, cz);
          if (!center) return;
          const edge = api.pr(R, 0, cz);
          const radius = edge ? Math.abs(edge[0] - center[0]) : (R * api.FOCAL) / cz;
          ctx.fillStyle = bg;
          ctx.beginPath();
          ctx.arc(center[0], center[1], radius * 0.985, 0, Math.PI * 2);
          ctx.fill();
          // 正面亮线
          for (const pts of set) {
            for (let i = 1; i < pts.length; i += 1) {
              const p = pts[i - 1];
              const q = pts[i];
              if (p[3] > 0 || q[3] > 0) {
                painter.line(api.pr(p[0], p[1], p[2] + cz), api.pr(q[0], q[1], q[2] + cz), 0.24, 0.9);
              }
            }
          }
          ctx.strokeStyle = `rgba(${ink},0.22)`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(center[0], center[1], radius, 0, Math.PI * 2);
          ctx.stroke();
          if (withRing) {
            const ringRadius = R * rnd(1.35, 1.42);
            const ring: { point: Point | null; front: boolean }[] = [];
            for (let i = 0; i <= 150; i += 1) {
              const a = (i / 150) * Math.PI * 2;
              const x = Math.cos(a) * ringRadius;
              const y = Math.sin(a) * ringRadius;
              const b = api.rz(x, y, ringTilt);
              const d = api.ry(b[0], 0, ringSpin + age * 0.08);
              const e = api.rx(b[1], d[1], 0.35);
              ring.push({ point: api.pr(d[0], e[0], d[1] + cz), front: e[1] < 0 });
            }
            for (let i = 1; i < ring.length; i += 1) {
              painter.line(ring[i - 1].point, ring[i].point, ring[i].front ? 0.3 : 0.07, 0.9);
            }
          }
          const ma = age * 0.5 + moonAngle;
          const moon = api.pr(
            Math.cos(ma) * moonRadius,
            Math.sin(ma) * moonRadius * 0.35,
            cz + Math.sin(ma * 1.7) * 260,
          );
          if (moon) painter.dot(moon[0], moon[1], 2.5, 0.7);
        },
      };
    },
  };
}

/** 小行星带：多面体岩石迎面飞来。 */
function asteroidScene(api: SceneApi): SceneDef {
  return {
    label: '小行星带',
    make() {
      const base: [number, number, number][] = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
      ];
      const faces = [
        [0, 2, 4],
        [2, 1, 4],
        [1, 3, 4],
        [3, 0, 4],
        [2, 0, 5],
        [1, 2, 5],
        [3, 1, 5],
        [0, 3, 5],
      ];
      const rocks: {
        vs: [number, number, number][];
        x: number;
        y: number;
        z: number;
        ax: number;
        ay: number;
        sx: number;
        sy: number;
        v: number;
      }[] = [];
      for (let i = 0; i < 32; i += 1) {
        const size = rnd(16, 80);
        const vs = base.map(
          (v): [number, number, number] => [
            v[0] * size * rnd(0.6, 1.3),
            v[1] * size * rnd(0.6, 1.3),
            v[2] * size * rnd(0.6, 1.3),
          ],
        );
        rocks.push({
          vs,
          x: rnd(-700, 700),
          y: rnd(-480, 480),
          z: rnd(40, 1300),
          ax: rnd(0, 6.28),
          ay: rnd(0, 6.28),
          sx: rnd(-0.8, 0.8),
          sy: rnd(-0.8, 0.8),
          v: rnd(55, 150),
        });
      }
      return {
        draw(age, dt, painter) {
          void age;
          for (const rock of rocks) {
            rock.z -= rock.v * dt;
            if (rock.z < 20) {
              rock.z = 1300;
              rock.x = rnd(-700, 700);
              rock.y = rnd(-480, 480);
            }
            rock.ax += rock.sx * dt;
            rock.ay += rock.sy * dt;
            const pts = rock.vs.map((v) => {
              const a = api.ry(v[0], v[2], rock.ay);
              const b = api.rx(v[1], a[1], rock.ax);
              return api.pr(a[0] + rock.x, b[0] + rock.y, a[1] + rock.z);
            });
            const alpha = clamp((1 - rock.z / 1300) * 0.55 + 0.05, 0.04, 0.6);
            for (const face of faces) {
              painter.line(pts[face[0]], pts[face[1]], alpha);
              painter.line(pts[face[1]], pts[face[2]], alpha);
              painter.line(pts[face[2]], pts[face[0]], alpha);
            }
          }
        },
      };
    },
  };
}

/** 轨道结构：多层倾斜圆环缓慢进动。 */
function ringsScene(api: SceneApi): SceneDef {
  return {
    label: '轨道结构',
    make() {
      const list = Array.from({ length: 6 }, () => ({
        R: rnd(110, 360),
        rx: rnd(0, 3.14),
        ry: rnd(0, 3.14),
        rz: rnd(0, 3.14),
        spin: rnd(-0.35, 0.35),
        cz: rnd(240, 720),
        phase: rnd(0, 6.28),
      }));
      return {
        draw(age, dt, painter) {
          const { ctx, ink } = api;
          void dt;
          for (const orbit of list) {
            const pts: { p: Point | null; z: number }[] = [];
            for (let i = 0; i <= 150; i += 1) {
              const a = (i / 150) * Math.PI * 2 + orbit.phase + age * orbit.spin;
              const b = api.rz(Math.cos(a) * orbit.R, Math.sin(a) * orbit.R, orbit.rz);
              const c = api.ry(b[0], 0, orbit.ry + age * 0.04);
              const d = api.rx(b[1], c[1], orbit.rx);
              pts.push({ p: api.pr(c[0], d[0], d[1] + orbit.cz), z: d[1] });
            }
            for (let i = 1; i < pts.length; i += 1) {
              painter.line(pts[i - 1].p, pts[i].p, pts[i].z < 0 ? 0.06 : 0.26, 0.9);
              if (i % 30 === 0 && pts[i].z > 0 && pts[i].p) {
                painter.dot(pts[i].p![0], pts[i].p![1], 2.4, 0.6);
              }
            }
          }
          const center = api.pr(0, 0, 520);
          if (center) {
            ctx.fillStyle = `rgba(${ink},0.9)`;
            ctx.fillRect(center[0] - 2, center[1] - 2, 4, 4);
          }
        },
      };
    },
  };
}

/** 事件视界：黑洞扭曲空间网格与吸积盘。 */
function blackholeScene(api: SceneApi): SceneDef {
  return {
    label: '事件视界',
    make() {
      const R = rnd(78, 128);
      const parts = Array.from({ length: 120 }, () => ({
        a: rnd(0, 6.28),
        r: rnd(1.05, 2.9),
        v: rnd(0.15, 0.5),
        s: rnd(1, 2.4),
      }));
      const bend = (x: number, y: number): Point => {
        const dx = x - api.W * 0.5;
        const dy = y - api.H * 0.5;
        const d = Math.hypot(dx, dy) || 0.001;
        const pull = (R * R * 2.2) / (d * d + R * 1.4);
        const nd = Math.max(d - pull, R * 1.03);
        return [api.W * 0.5 + (dx / d) * nd, api.H * 0.5 + (dy / d) * nd, 0, 1];
      };
      return {
        draw(age, dt, painter) {
          const { ctx, ink } = api;
          const cx = api.W * 0.5;
          const cy = api.H * 0.5;
          for (let y = -api.H; y <= api.H * 2; y += 62) {
            let prev: Point | null = null;
            for (let x = -40; x <= api.W + 40; x += 36) {
              const p = bend(x, y);
              if (prev) painter.line(prev, p, 0.075, 0.8);
              prev = p;
            }
          }
          for (let x = -40; x <= api.W + 40; x += 62) {
            let prev: Point | null = null;
            for (let y = -20; y <= api.H + 20; y += 38) {
              const p = bend(x, y);
              if (prev) painter.line(prev, p, 0.075, 0.8);
              prev = p;
            }
          }
          ctx.fillStyle = api.bg;
          ctx.beginPath();
          ctx.arc(cx, cy, R * 1.005, 0, Math.PI * 2);
          ctx.fill();
          for (let k = 0; k < 3; k += 1) {
            const rad = R * (1.35 + k * 0.42);
            const tilt = 0.25 + 0.12 * k;
            const pts: Point[] = [];
            for (let i = 0; i <= 180; i += 1) {
              const a = (i / 180) * Math.PI * 2 + age * (0.2 + k * 0.09);
              const ex = Math.cos(a) * rad;
              const ey = Math.sin(a) * rad * tilt;
              const q = [Math.cos(a + k) * ex, Math.sin(a + k) * ex + ey];
              pts.push(bend(cx + q[0], cy + q[1]));
            }
            for (let i = 1; i < pts.length; i += 1) {
              painter.line(pts[i - 1], pts[i], 0.22 - k * 0.04, 1);
            }
          }
          ctx.strokeStyle = `rgba(${ink},0.9)`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, R * 1.04, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = `rgba(${ink},0.2)`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(cx, cy, R * 1.16, 0, Math.PI * 2);
          ctx.stroke();
          for (const p of parts) {
            p.r -= p.v * dt;
            if (p.r < 1.04) p.r = rnd(2.4, 3.1);
            p.a += dt * (0.6 + p.v);
            const q = bend(cx + Math.cos(p.a) * R * p.r, cy + Math.sin(p.a) * R * p.r * 0.55);
            painter.dot(q[0], q[1], p.s, clamp(0.7 - (p.r - 1) / 3, 0.06, 0.7));
          }
        },
      };
    },
  };
}

/** 深空坐标：上下两组透视网格向远处延伸。 */
function gridScene(api: SceneApi): SceneDef {
  return {
    label: '深空坐标',
    make() {
      const gap = rnd(90, 150);
      const ceiling = Math.random() < 0.5;
      return {
        draw(age, dt, painter) {
          const offset = (age * 95) % gap;
          const depths = [2, 8, 20, 40, 70, 110, 170, 260, 400, 600, 900, 1300];
          for (const sign of [1, ceiling ? -1 : 1]) {
            const y = sign * Math.min(api.H * 0.34, 260);
            for (let x = -1400; x <= 1400; x += gap) {
              let prev: Point | null = null;
              for (const z of depths) {
                const p = api.pr(x, y, z);
                if (prev) painter.line(prev, p, 0.14 * (1 - clamp(z / 1300, 0, 1)) + 0.01, 0.8);
                prev = p;
              }
            }
            for (let k = 0; k < 12; k += 1) {
              const z = offset + k * gap;
              if (z < 3) continue;
              let prev: Point | null = null;
              for (let x = -1400; x <= 1400; x += 140) {
                const p = api.pr(x, y, z);
                if (prev) painter.line(prev, p, 0.13 * (1 - clamp(z / 1400, 0, 1)), 0.8);
                prev = p;
              }
            }
          }
          for (let i = 0; i < 40; i += 1) {
            const z = 300 + ((i * 173 + age * 40) % 900);
            const p = api.pr(Math.sin(i * 12.9) * 520, Math.cos(i * 7.3) * 300, z);
            if (p) painter.dot(p[0], p[1], 1.8, 0.4);
          }
          void dt;
        },
      };
    },
  };
}

/** 星图网络：节点连线缓慢旋转。 */
function constellationScene(api: SceneApi): SceneDef {
  return {
    label: '星图网络',
    make() {
      const nodes: Vec[] = [];
      const edges: [number, number, number][] = [];
      for (let i = 0; i < 84; i += 1) {
        nodes.push([rnd(-620, 620), rnd(-420, 420), rnd(120, 980), rnd(1, 2.6)]);
      }
      for (let i = 0; i < nodes.length; i += 1) {
        const near: [number, number][] = [];
        for (let j = 0; j < nodes.length; j += 1) {
          if (i === j) continue;
          const a = nodes[i];
          const b = nodes[j];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (d < 230) near.push([d, j]);
        }
        near.sort((a, b) => a[0] - b[0]);
        for (let k = 0; k < Math.min(3, near.length); k += 1) {
          edges.push([i, near[k][1], 1 - near[k][0] / 230]);
        }
      }
      return {
        draw(age, dt, painter) {
          const yaw = age * 0.055;
          const pitch = Math.sin(age * 0.13) * 0.2;
          const pts = nodes.map((n) => {
            const a = api.ry(n[0], n[2], yaw);
            const b = api.rx(n[1], a[1], pitch);
            return api.pr(a[0], b[0], b[1] + 200);
          });
          for (const edge of edges) {
            painter.line(pts[edge[0]], pts[edge[1]], clamp(edge[2] * 0.22, 0.01, 0.22), 0.8);
          }
          for (let i = 0; i < pts.length; i += 1) {
            const p = pts[i];
            if (!p) continue;
            const bright = i % 17 === 0 ? 0.85 : 0.42;
            painter.dot(p[0], p[1], nodes[i][3], bright);
            if (bright > 0.8) {
              painter.line([p[0] - 7, p[1], 0, 1], [p[0] + 7, p[1], 0, 1], 0.35, 0.8);
              painter.line([p[0], p[1] - 7, 0, 1], [p[0], p[1] + 7, 0, 1], 0.35, 0.8);
            }
          }
          void dt;
        },
      };
    },
  };
}

/** 虫洞隧道：多圈旋转的环带向镜头推进。 */
function wormholeScene(api: SceneApi): SceneDef {
  return {
    label: '虫洞隧道',
    make() {
      const seg = 44;
      const R = rnd(210, 330);
      const twist = rnd(0.7, 1.9);
      const spin = rnd(-0.3, 0.3);
      const offset = rnd(0, Math.PI * 2);
      return {
        draw(age, dt, painter) {
          const shift = (age * 170) % 54;
          for (let k = 0; k < 25; k += 1) {
            const z = 26 + k * 54 - shift;
            if (z < 9) continue;
            const w = R * (0.86 + 0.1 * Math.sin(k * 0.45 + offset));
            const pts: (Point | null)[] = [];
            for (let i = 0; i <= seg; i += 1) {
              const a = (i / seg) * Math.PI * 2 + k * twist * 0.13 + age * spin + offset;
              pts.push(api.pr(Math.cos(a) * w, Math.sin(a) * w, z));
            }
            const alpha = clamp(0.3 - k * 0.009, 0.035, 0.3);
            for (let i = 1; i < pts.length; i += 1) painter.line(pts[i - 1], pts[i], alpha);
          }
          for (let j = 0; j < seg; j += 4) {
            let prev: Point | null = null;
            for (let k = 0; k < 25; k += 1) {
              const z = 26 + k * 54 - shift;
              if (z < 9) {
                prev = null;
                continue;
              }
              const a = (j / seg) * Math.PI * 2 + k * twist * 0.13 + age * spin + offset;
              const p = api.pr(Math.cos(a) * R, Math.sin(a) * R, z);
              if (prev) painter.line(prev, p, 0.1);
              prev = p;
            }
          }
          void dt;
        },
      };
    },
  };
}

/** 戴森群：球面上的密集光点与中心恒星。 */
function dysonScene(api: SceneApi): SceneDef {
  return {
    label: '戴森群',
    make() {
      const R = rnd(190, 300);
      const N = 640;
      const tilt = rnd(-0.7, 0.7);
      const pts: Vec[] = [];
      for (let i = 0; i < N; i += 1) {
        const y = 1 - (2 * (i + 0.5)) / N;
        const radius = Math.sqrt(1 - y * y);
        const a = i * 2.399963;
        pts.push([Math.cos(a) * radius * R, y * R, Math.sin(a) * radius * R, rnd(1, 2.4)]);
      }
      return {
        draw(age, dt, painter) {
          const cz = 620;
          for (const p of pts) {
            const a = api.ry(p[0], p[2], age * 0.07);
            const b = api.rx(p[1], a[1], tilt);
            const q = api.pr(a[0], b[0], b[1] + cz);
            if (!q) continue;
            painter.dot(q[0], q[1], p[3], clamp(0.05 + (b[1] / R + 1) * 0.13, 0.02, 0.38));
          }
          const c = api.pr(0, 0, cz);
          if (!c) return;
          const g = api.ctx.createRadialGradient(c[0], c[1], 0, c[0], c[1], 46);
          g.addColorStop(0, `rgba(${api.ink},0.95)`);
          g.addColorStop(0.25, `rgba(${api.ink},0.28)`);
          g.addColorStop(1, `rgba(${api.ink},0)`);
          api.ctx.fillStyle = g;
          api.ctx.beginPath();
          api.ctx.arc(c[0], c[1], 46, 0, Math.PI * 2);
          api.ctx.fill();
          void dt;
        },
      };
    },
  };
}

/** 流星雨：大量斜向划过的流星。 */
function meteorScene(api: SceneApi): SceneDef {
  return {
    label: '流星雨',
    make() {
      const list = Array.from({ length: 120 }, () => ({
        x: rnd(-1000, 1000),
        y: rnd(-800, 800),
        z: rnd(120, 1400),
        vx: rnd(70, 220) * (Math.random() < 0.5 ? -1 : 1),
        vy: rnd(-160, -50),
        vz: rnd(-190, -50),
        s: rnd(0.7, 1.8),
      }));
      const reset = (m: (typeof list)[number]): void => {
        m.x = rnd(-1100, 600);
        m.y = rnd(200, 900);
        m.z = rnd(300, 1400);
      };
      return {
        draw(age, dt, painter) {
          for (const m of list) {
            m.x += m.vx * dt;
            m.y += m.vy * dt;
            m.z += m.vz * dt;
            if (m.z < 40 || m.y < -900 || m.x > 1200 || m.x < -1200) reset(m);
            const head = api.pr(m.x, m.y, m.z);
            const tail = api.pr(m.x - m.vx * 0.16, m.y - m.vy * 0.16, m.z - m.vz * 0.16);
            if (!head || !tail) continue;
            painter.line(tail, head, clamp((1 - m.z / 1400) * 0.75 * m.s, 0.02, 0.75), m.s > 1.4 ? 1.4 : 0.8);
          }
          void age;
        },
      };
    },
  };
}

/** 引力波纹：两个质点搅动时空网格。 */
function gravityWaveScene(api: SceneApi): SceneDef {
  return {
    label: '引力波纹',
    make() {
      const sep = rnd(70, 130);
      const omega = rnd(0.35, 0.8);
      const amp = rnd(26, 48);
      return {
        draw(age, dt, painter) {
          const a = age * omega;
          const s1: [number, number] = [Math.cos(a) * sep, Math.sin(a) * sep];
          const s2: [number, number] = [-s1[0], -s1[1]];
          const disp = (x: number, z: number): number => {
            const d1 = Math.hypot(x - s1[0], z - s1[1]);
            const d2 = Math.hypot(x - s2[0], z - s2[1]);
            return (
              (amp * Math.sin(d1 * 0.045 - age * 2.2)) / (1 + d1 * 0.012) +
              (amp * Math.sin(d2 * 0.045 - age * 2.2)) / (1 + d2 * 0.012)
            );
          };
          for (let z = 80; z <= 1250; z += 90) {
            let prev: Point | null = null;
            for (let x = -900; x <= 900; x += 60) {
              const p = api.pr(x, disp(x, z) - 110, z);
              if (prev) painter.line(prev, p, 0.12);
              prev = p;
            }
          }
          for (let x = -900; x <= 900; x += 120) {
            let prev: Point | null = null;
            for (let z = 80; z <= 1250; z += 70) {
              const p = api.pr(x, disp(x, z) - 110, z);
              if (prev) painter.line(prev, p, 0.1);
              prev = p;
            }
          }
          for (const s of [s1, s2]) {
            const p = api.pr(s[0], disp(s[0], s[1]) - 110, s[1]);
            if (p) painter.dot(p[0], p[1], 4, 0.9);
          }
          void dt;
        },
      };
    },
  };
}

/** 跃迁回廊：一列旋转方框向远处延伸。 */
function portalScene(api: SceneApi): SceneDef {
  return {
    label: '跃迁回廊',
    make() {
      const gap = rnd(75, 125);
      const rw = rnd(200, 320);
      const rh = rnd(140, 230);
      const spin = rnd(-0.25, 0.25);
      return {
        draw(age, dt, painter) {
          const shift = (age * 150) % gap;
          const frames: (Point[] | null)[] = [];
          for (let k = 0; k < 20; k += 1) {
            const z = 30 + k * gap - shift;
            if (z < 8) {
              frames.push(null);
              continue;
            }
            const a = age * spin + k * 0.05;
            const corners: [number, number][] = [
              [-rw, -rh],
              [rw, -rh],
              [rw, rh],
              [-rw, rh],
            ];
            const frame = corners.map((v) => {
              const x = v[0] * Math.cos(a) - v[1] * Math.sin(a);
              const y = v[0] * Math.sin(a) + v[1] * Math.cos(a);
              return api.pr(x, y, z) as Point;
            });
            frames.push(frame);
            const alpha = clamp(0.42 - k * 0.018, 0.03, 0.42);
            for (let i = 0; i < 4; i += 1) painter.line(frame[i], frame[(i + 1) % 4], alpha, 1);
          }
          for (let k = 1; k < frames.length; k += 1) {
            const a = frames[k - 1];
            const b = frames[k];
            if (!a || !b) continue;
            for (let i = 0; i < 4; i += 1) painter.line(a[i], b[i], 0.09, 0.8);
          }
          void dt;
        },
      };
    },
  };
}

/** 螺旋星系：双/三旋臂星系缓慢转动。 */
function galaxyScene(api: SceneApi): SceneDef {
  return {
    label: '螺旋星系',
    make() {
      const arms = 2 + ((Math.random() * 2) | 0);
      const N = 900;
      const Rmax = rnd(320, 520);
      const tilt = rnd(0.25, 1.05);
      const pts: Vec[] = [];
      for (let i = 0; i < N; i += 1) {
        const t = Math.random() ** 0.65;
        pts.push([i % arms, t, rnd(-0.14, 0.14) + t * rnd(-0.1, 0.1), rnd(1, 2.4)]);
      }
      return {
        draw(age, dt, painter) {
          for (const p of pts) {
            const t = p[1];
            const r = t * Rmax + 20;
            const ang = (p[0] / arms) * Math.PI * 2 + t * 3.6 + age * (0.28 / (0.4 + t));
            const x = Math.cos(ang) * r + p[2] * 40;
            const z = Math.sin(ang) * r + p[2] * 40;
            const yz = api.rx(0, z, tilt);
            const q = api.pr(x, yz[0], yz[1] + 720);
            if (!q) continue;
            painter.dot(q[0], q[1], p[3], clamp((1 - t) * 0.22 + 0.03, 0.02, 0.26));
          }
          const c = api.pr(0, 0, 720);
          if (c) {
            api.ctx.fillStyle = `rgba(${api.ink},0.85)`;
            api.ctx.fillRect(c[0] - 3, c[1] - 3, 6, 6);
          }
          void dt;
        },
      };
    },
  };
}

/** 通用多面体阵列：晶体、方碑、碎片共用。 */
function polyField(
  api: SceneApi,
  label: string,
  cfg: {
    shape: 'tetra' | 'cube' | 'octa';
    count: number;
    size: [number, number];
    spread: [number, number, number];
    drift: [number, number];
    spin: number;
    alpha: number;
    mode?: 'random' | 'grid' | 'shell';
    shell?: number;
  },
): SceneDef {
  return {
    label,
    make() {
      const shapes = {
        octa: {
          v: [
            [1, 0, 0],
            [-1, 0, 0],
            [0, 1, 0],
            [0, -1, 0],
            [0, 0, 1],
            [0, 0, -1],
          ],
          e: [
            [0, 2],
            [2, 1],
            [1, 3],
            [3, 0],
            [0, 4],
            [1, 4],
            [2, 4],
            [3, 4],
            [0, 5],
            [1, 5],
            [2, 5],
            [3, 5],
          ],
        },
        cube: {
          v: [
            [-1, -1, -1],
            [1, -1, -1],
            [1, 1, -1],
            [-1, 1, -1],
            [-1, -1, 1],
            [1, -1, 1],
            [1, 1, 1],
            [-1, 1, 1],
          ],
          e: [
            [0, 1],
            [1, 2],
            [2, 3],
            [3, 0],
            [4, 5],
            [5, 6],
            [6, 7],
            [7, 4],
            [0, 4],
            [1, 5],
            [2, 6],
            [3, 7],
          ],
        },
        tetra: {
          v: [
            [1, 1, 1],
            [-1, -1, 1],
            [-1, 1, -1],
            [1, -1, -1],
          ],
          e: [
            [0, 1],
            [1, 2],
            [2, 0],
            [0, 3],
            [1, 3],
            [2, 3],
          ],
        },
      }[cfg.shape];
      const objects: {
        x: number;
        y: number;
        z: number;
        s: number;
        ax: number;
        ay: number;
        sx: number;
        sy: number;
        v: number;
        vv: [number, number, number][];
      }[] = [];
      const n = Math.ceil(Math.sqrt(cfg.count));
      for (let i = 0; i < cfg.count; i += 1) {
        let x = 0;
        let y = 0;
        if (cfg.mode === 'shell') {
          const a = rnd(0, Math.PI * 2);
          const r = rnd((cfg.shell ?? 420) * 0.35, cfg.shell ?? 420);
          x = Math.cos(a) * r;
          y = Math.sin(a) * r;
        } else if (cfg.mode === 'grid') {
          x = ((i % n) / (n - 1) - 0.5) * cfg.spread[0];
          y = (Math.floor(i / n) / (n - 1) - 0.5) * cfg.spread[1];
        } else {
          x = rnd(-cfg.spread[0], cfg.spread[0]);
          y = rnd(-cfg.spread[1], cfg.spread[1]);
        }
        objects.push({
          x,
          y,
          z: rnd(160, cfg.spread[2]),
          s: rnd(cfg.size[0], cfg.size[1]),
          ax: rnd(0, 6.28),
          ay: rnd(0, 6.28),
          sx: rnd(-cfg.spin, cfg.spin),
          sy: rnd(-cfg.spin, cfg.spin),
          v: rnd(cfg.drift[0], cfg.drift[1]),
          vv: shapes.v.map((p) => [
            p[0] * rnd(0.7, 1.25),
            p[1] * rnd(0.7, 1.25),
            p[2] * rnd(0.7, 1.25),
          ]),
        });
      }
      return {
        draw(age, dt, painter) {
          for (const o of objects) {
            o.z -= o.v * dt;
            if (o.z < 20) {
              o.z = cfg.spread[2];
              if (cfg.mode !== 'grid') {
                o.x = rnd(-cfg.spread[0], cfg.spread[0]);
                o.y = rnd(-cfg.spread[1], cfg.spread[1]);
              }
            }
            o.ax += o.sx * dt;
            o.ay += o.sy * dt;
            const pts = o.vv.map((v) => {
              const a = api.ry(v[0], v[2], o.ay);
              const b = api.rx(v[1], a[1], o.ax);
              return api.pr(a[0] * o.s + o.x, b[0] * o.s + o.y, a[1] * o.s + o.z);
            });
            const alpha = clamp((1 - o.z / cfg.spread[2]) * cfg.alpha + 0.03, 0.03, cfg.alpha);
            for (const edge of shapes.e) painter.line(pts[edge[0]], pts[edge[1]], alpha);
          }
          void age;
        },
      };
    },
  };
}

/** 通用光弦隧道。 */
function helixTunnel(
  api: SceneApi,
  label: string,
  cfg: {
    strands: number;
    radius: number;
    pitch: number;
    spin: number;
    speed: number;
    wobble: number;
    alpha: number;
    brace?: boolean;
  },
): SceneDef {
  return {
    label,
    make() {
      return {
        draw(age, dt, painter) {
          const step = 52;
          const shift = (age * cfg.speed) % step;
          for (let s = 0; s < cfg.strands; s += 1) {
            let prev: Point | null = null;
            for (let k = 0; k < 26; k += 1) {
              const z = 24 + k * step - shift;
              if (z < 8) {
                prev = null;
                continue;
              }
              const a =
                (s / cfg.strands) * Math.PI * 2 + (z / cfg.pitch) * Math.PI * 2 + age * cfg.spin;
              const r = cfg.radius * (1 + cfg.wobble * Math.sin(k * 0.35 + s));
              const p = api.pr(Math.cos(a) * r, Math.sin(a) * r, z);
              if (prev) painter.line(prev, p, clamp(cfg.alpha - k * 0.007, 0.02, cfg.alpha), 1);
              prev = p;
            }
          }
          if (cfg.brace) {
            for (let k = 0; k < 26; k += 3) {
              const z = 24 + k * step - shift;
              if (z < 8) continue;
              const pts: (Point | null)[] = [];
              for (let s = 0; s <= cfg.strands; s += 1) {
                const a =
                  ((s % cfg.strands) / cfg.strands) * Math.PI * 2 +
                  (z / cfg.pitch) * Math.PI * 2 +
                  age * cfg.spin;
                pts.push(api.pr(Math.cos(a) * cfg.radius, Math.sin(a) * cfg.radius, z));
              }
              for (let i = 1; i < pts.length; i += 1) {
                painter.line(pts[i - 1], pts[i], cfg.alpha * 0.35, 0.8);
              }
            }
          }
          void dt;
        },
      };
    },
  };
}

/** 通用放射粒子爆发。 */
function radialBurst(
  api: SceneApi,
  label: string,
  cfg: {
    count: number;
    range: number;
    speed: number;
    trail: number;
    inward: boolean;
    size: [number, number];
    alpha: number;
    cz: number;
  },
): SceneDef {
  return {
    label,
    make() {
      const ps = Array.from({ length: cfg.count }, () => {
        const a = rnd(0, Math.PI * 2);
        const b = Math.acos(rnd(-1, 1));
        return {
          d: [
            Math.cos(a) * Math.sin(b),
            Math.cos(b),
            Math.sin(a) * Math.sin(b),
          ] as [number, number, number],
          r: rnd(20, cfg.range),
          s: rnd(cfg.size[0], cfg.size[1]),
        };
      });
      return {
        draw(age, dt, painter) {
          for (const p of ps) {
            let r = p.r + (cfg.inward ? -1 : 1) * age * cfg.speed;
            r = ((r % cfg.range) + cfg.range) % cfg.range;
            const r2 =
              ((r + (cfg.inward ? 1 : -1) * cfg.trail) % cfg.range + cfg.range) % cfg.range;
            const q = api.pr(p.d[0] * r, p.d[1] * r, p.d[2] * r + cfg.cz);
            const t = api.pr(p.d[0] * r2, p.d[1] * r2, p.d[2] * r2 + cfg.cz);
            if (q && t) {
              painter.line(t, q, clamp((1 - r / cfg.range) * cfg.alpha, 0.02, cfg.alpha), p.s > 2 ? 1.3 : 0.8);
            } else if (q) {
              painter.dot(q[0], q[1], p.s, cfg.alpha * 0.5);
            }
          }
          void dt;
        },
      };
    },
  };
}

/** 通用曲面网格（环面 / 波浪 / 球面）。 */
function surfaceMesh(
  api: SceneApi,
  label: string,
  cfg: {
    type: 'torus' | 'wave' | 'sphere';
    R?: number;
    r?: number;
    k?: number;
    amp?: number;
    scale?: number;
    u: number;
    v: number;
    spin: number;
    tilt: number;
    alpha: number;
    cz?: number;
  },
): SceneDef {
  return {
    label,
    make() {
      const point = (u: number, v: number): [number, number, number] => {
        const R = cfg.R ?? 190;
        if (cfg.type === 'torus') {
          const r = cfg.r ?? 60;
          return [
            (R + r * Math.cos(v)) * Math.cos(u),
            (R + r * Math.cos(v)) * Math.sin(u),
            r * Math.sin(v),
          ];
        }
        if (cfg.type === 'wave') {
          const s = cfg.scale ?? 20;
          return [u * s, Math.sin(u * (cfg.k ?? 0.28)) * Math.cos(v * (cfg.k ?? 0.28)) * (cfg.amp ?? 55), v * s];
        }
        return [R * Math.cos(u / 2) * Math.cos(v), R * Math.sin(u / 2), R * Math.cos(u / 2) * Math.sin(v)];
      };
      return {
        draw(age, dt, painter) {
          const cz = cfg.cz ?? 700;
          const trace = (fixed: number, isU: boolean): void => {
            let prev: Point | null = null;
            const steps = isU ? cfg.v : cfg.u;
            for (let j = 0; j <= steps; j += 1) {
              const u = isU ? fixed : -Math.PI + (2 * Math.PI * j) / cfg.u;
              const v = isU ? -Math.PI + (2 * Math.PI * j) / cfg.v : fixed;
              const p = point(u, v);
              const a = api.ry(p[0], p[2], age * cfg.spin);
              const b = api.rx(p[1], a[1], cfg.tilt);
              const q = api.pr(a[0], b[0], b[1] + cz);
              if (prev) painter.line(prev, q, cfg.alpha * (b[1] > 0 ? 1 : 0.32));
              prev = q;
            }
          };
          for (let i = 0; i < cfg.u; i += 2) trace(-Math.PI + (2 * Math.PI * i) / cfg.u, true);
          for (let j = 0; j < cfg.v; j += 2) trace(-Math.PI + (2 * Math.PI * j) / cfg.v, false);
          void dt;
        },
      };
    },
  };
}

/** 通用轨道群。 */
function orbitSwarm(
  api: SceneApi,
  label: string,
  cfg: {
    count: number;
    a: [number, number];
    ecc: number;
    tilt: number;
    speed: [number, number];
    alpha: number;
    trail?: boolean;
    cz?: number;
  },
): SceneDef {
  return {
    label,
    make() {
      const ps = Array.from({ length: cfg.count }, () => ({
        a: rnd(cfg.a[0], cfg.a[1]),
        e: rnd(0.1, cfg.ecc),
        ph: rnd(0, 6.28),
        tilt: rnd(-cfg.tilt, cfg.tilt),
        sp: rnd(cfg.speed[0], cfg.speed[1]),
        s: rnd(1, 2.6),
      }));
      return {
        draw(age, dt, painter) {
          const cz = cfg.cz ?? 700;
          for (const p of ps) {
            const th = p.ph + age * p.sp;
            const b = api.rx(0, Math.sin(th) * p.a * p.e, p.tilt);
            const q = api.pr(Math.cos(th) * p.a, b[0], cz + b[1]);
            if (!q) continue;
            painter.dot(q[0], q[1], p.s, cfg.alpha * (b[1] > 0 ? 1 : 0.45));
            if (cfg.trail) {
              const th2 = th - 0.08;
              const b2 = api.rx(0, Math.sin(th2) * p.a * p.e, p.tilt);
              const t = api.pr(Math.cos(th2) * p.a, b2[0], cz + b2[1]);
              if (t) painter.line(t, q, cfg.alpha * 0.5, 0.8);
            }
          }
          void dt;
        },
      };
    },
  };
}

/** 通用光束场。 */
function beamField(
  api: SceneApi,
  label: string,
  cfg: {
    count: number;
    spread: number;
    len: [number, number];
    speed: [number, number];
    angle: number;
    jitter: number;
    alpha: number;
  },
): SceneDef {
  return {
    label,
    make() {
      const beams = Array.from({ length: cfg.count }, () => ({
        x: rnd(-cfg.spread, cfg.spread),
        y: rnd(-cfg.spread * 0.7, cfg.spread * 0.7),
        z: rnd(80, 1200),
        len: rnd(cfg.len[0], cfg.len[1]),
        v: rnd(cfg.speed[0], cfg.speed[1]),
        a: cfg.angle + rnd(-cfg.jitter, cfg.jitter),
      }));
      return {
        draw(age, dt, painter) {
          for (const b of beams) {
            b.z -= b.v * dt;
            if (b.z < 20) {
              b.z = 1200;
              b.x = rnd(-cfg.spread, cfg.spread);
              b.y = rnd(-cfg.spread * 0.7, cfg.spread * 0.7);
            }
            const dx = Math.cos(b.a) * b.len;
            const dy = Math.sin(b.a) * b.len;
            painter.line(
              api.pr(b.x, b.y, b.z),
              api.pr(b.x + dx, b.y + dy, b.z + b.len * 0.15),
              clamp((1 - b.z / 1200) * cfg.alpha, 0.02, cfg.alpha),
              1,
            );
          }
          void age;
        },
      };
    },
  };
}

/* ============================ 导演与渲染 ============================ */

const CROSSFADE = 1.8;
const REPEAT_COOLDOWN = 10 * 60 * 1000;

/** 背景动效速度：静止 / 舒缓 / 标准 / 快速。 */
export type InterstellarMotion = 'off' | 'slow' | 'normal' | 'fast';

class InterstellarBackground {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  /** 视口尺寸与焦距：场景闭包通过 api 实时读取，因此保持可读。 */
  W = 0;
  H = 0;
  FOCAL = 1;
  private DPR = 1;
  private ink = '255,255,255';
  private bg = '#0a0a0a';
  private scenes: SceneDef[] = [];
  private current: Scene | null = null;
  private previous: Scene | null = null;
  private currentIndex = -1;
  private age = 0;
  private previousAge = 0;
  private life = 0;
  private phase: 'run' | 'trans' = 'run';
  private transT = 0;
  private bag: number[] = [];
  private lastUsed = new Map<number, number>();
  private raf = 0;
  private lastFrame = 0;
  private running = false;
  /** 当前背景动效速度。 */
  private motion: InterstellarMotion = 'normal';
  /** 场景运动速度倍率：舒缓更慢、快速更快。 */
  private speedScale = 1;
  /** 两帧之间的最小间隔：舒缓降到约 15fps，快速提到约 30fps。 */
  private minFrame = 0.05;
  /** 连续超慢帧计数：超过阈值就停下，避免拖垮主线程。 */
  private slowFrames = 0;
  /** 进入后台的时刻，用于判断回来时是否要换场景。 */
  private hiddenAt = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ep-interstellar';
    this.canvas.setAttribute('aria-hidden', 'true');
    // 不用 willReadFrequently：那会强制走 CPU 画布，线条发虚、还有颗粒感。
    const ctx = this.canvas.getContext('2d', { alpha: true, desynchronized: true });
    if (!ctx) throw new Error('canvas 2d unavailable');
    this.ctx = ctx;
    this.syncTheme();
    this.scenes = this.buildScenes();
  }

  /** 读取主题色：深色白线、浅色黑线。 */
  private syncTheme(): void {
    const light = document.documentElement.dataset.theme === 'light';
    this.ink = light ? '0,0,0' : '255,255,255';
    this.bg = light ? '#f4f4f5' : '#0a0a0a';
  }

  /** 所有可切换场景。 */
  private buildScenes(): SceneDef[] {
    return [
      warpScene(this.api()),
      nebulaScene(this.api()),
      planetScene(this.api()),
      asteroidScene(this.api()),
      ringsScene(this.api()),
      blackholeScene(this.api()),
      gridScene(this.api()),
      constellationScene(this.api()),
      wormholeScene(this.api()),
      dysonScene(this.api()),
      meteorScene(this.api()),
      gravityWaveScene(this.api()),
      portalScene(this.api()),
      galaxyScene(this.api()),
      polyField(this.api(), '晶体集群', { shape: 'tetra', count: 56, size: [12, 42], spread: [700, 480, 1200], drift: [40, 110], spin: 0.6, alpha: 0.5 }),
      polyField(this.api(), '方碑阵列', { shape: 'cube', count: 44, size: [18, 58], spread: [820, 520, 1200], drift: [30, 80], spin: 0.3, alpha: 0.45, mode: 'grid' }),
      polyField(this.api(), '星骸碎片', { shape: 'octa', count: 66, size: [8, 50], spread: [760, 500, 1200], drift: [60, 160], spin: 1.1, alpha: 0.4 }),
      polyField(this.api(), '几何星云', { shape: 'cube', count: 52, size: [10, 36], spread: [700, 480, 1200], drift: [25, 70], spin: 0.5, alpha: 0.4, mode: 'shell', shell: 420 }),
      helixTunnel(this.api(), '光弦隧道', { strands: 3, radius: 240, pitch: 180, spin: 0.2, speed: 150, wobble: 0.05, alpha: 0.32 }),
      helixTunnel(this.api(), '双螺旋', { strands: 2, radius: 190, pitch: 130, spin: 0.45, speed: 190, wobble: 0.12, alpha: 0.4, brace: true }),
      helixTunnel(this.api(), '编织时空', { strands: 10, radius: 220, pitch: 340, spin: -0.3, speed: 110, wobble: 0.08, alpha: 0.2, brace: true }),
      radialBurst(this.api(), '超新星余晖', { count: 520, range: 420, speed: 90, trail: 18, inward: false, size: [1, 2.6], alpha: 0.35, cz: 700 }),
      radialBurst(this.api(), '内爆脉冲', { count: 480, range: 400, speed: 110, trail: 24, inward: true, size: [1, 2.4], alpha: 0.35, cz: 700 }),
      radialBurst(this.api(), '粒子风', { count: 420, range: 340, speed: 220, trail: 45, inward: false, size: [1, 1.8], alpha: 0.3, cz: 620 }),
      surfaceMesh(this.api(), '环面星体', { type: 'torus', R: 190, r: 65, u: 30, v: 16, spin: 0.2, tilt: 0.5, alpha: 0.24, cz: 700 }),
      surfaceMesh(this.api(), '涟漪薄膜', { type: 'wave', scale: 20, k: 0.28, amp: 55, u: 26, v: 20, spin: 0.15, tilt: 0.8, alpha: 0.22, cz: 700 }),
      surfaceMesh(this.api(), '测地线穹顶', { type: 'sphere', R: 200, u: 24, v: 18, spin: 0.28, tilt: 0.3, alpha: 0.24, cz: 720 }),
      orbitSwarm(this.api(), '双星盘', { count: 460, a: [80, 300], ecc: 0.8, tilt: 0.5, speed: [0.15, 0.5], alpha: 0.35, trail: true, cz: 700 }),
      orbitSwarm(this.api(), '行星环系', { count: 420, a: [180, 230], ecc: 0.98, tilt: 0.4, speed: [0.12, 0.22], alpha: 0.38, cz: 740 }),
      orbitSwarm(this.api(), '卫星方阵', { count: 300, a: [140, 340], ecc: 0.15, tilt: 0.8, speed: [0.05, 0.14], alpha: 0.32, trail: true, cz: 760 }),
      beamField(this.api(), '宇宙射线', { count: 150, spread: 800, len: [80, 320], speed: [120, 300], angle: 0.6, jitter: 0.35, alpha: 0.4 }),
      beamField(this.api(), '星际航道', { count: 90, spread: 900, len: [200, 600], speed: [90, 200], angle: 0, jitter: 0.06, alpha: 0.28 }),
      beamField(this.api(), '激光雨', { count: 140, spread: 750, len: [100, 260], speed: [180, 380], angle: 1.2, jitter: 0.25, alpha: 0.35 }),
    ];
  }

  /** 场景运行时读取的投影与噪声接口。 */
  private api(): SceneApi {
    const owner = this;
    return {
      get W() {
        return owner.W;
      },
      get H() {
        return owner.H;
      },
      get FOCAL() {
        return owner.FOCAL;
      },
      ctx: this.ctx,
      get ink() {
        return owner.ink;
      },
      get bg() {
        return owner.bg;
      },
      pr: (x, y, z) => project(owner, x, y, z),
      ry: (x, z, a) => {
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [x * c + z * s, -x * s + z * c];
      },
      rx: (y, z, a) => {
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [y * c - z * s, y * s + z * c];
      },
      rz: (x, y, a) => {
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [x * c - y * s, x * s + y * c];
      },
      rnd,
      clamp,
      gauss,
    };
  }

  /** 挂载到 body 并开始播放。 */
  mount(): void {
    if (this.canvas.isConnected) return;
    document.body.insertBefore(this.canvas, document.body.firstChild);
    // 启动前先按设置页保存的动效档位初始化，避免先按默认速度跑一帧。
    const initial = document.documentElement.dataset.bgMotion;
    if (initial === 'off' || initial === 'slow' || initial === 'fast') this.motion = initial;
    this.applyMotionProfile();
    this.resize();
    window.addEventListener('resize', () => this.resize());
    // 页面被销毁（返回退出 / 系统回收）前先停掉动画并藏起画布，
    // 避免渲染线程还在绘制时系统回收 Surface，触发安卓原生崩溃。
    window.addEventListener('pagehide', () => {
      this.stop();
      this.canvas.style.visibility = 'hidden';
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.hiddenAt = performance.now();
        this.stop();
        this.canvas.style.visibility = 'hidden';
        return;
      }
      this.canvas.style.visibility = 'visible';
      // 回到前台且离开超过 1.2 秒：换一幕新的随机场景，避免每次回来都是同一幅画面。
      if (performance.now() - this.hiddenAt > 1200) this.nextScene();
      this.start();
    });
    // 主题切换时换一套线色，并清掉残留画面。
    new MutationObserver(() => {
      this.syncTheme();
      // 画布可能因慢帧保护 / 后台而停在旧配色的一帧上：换主题后立刻重绘。
      this.slowFrames = 0;
      this.stop();
      if (this.motion === 'off') this.drawFrame(0);
      else this.start();
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    this.start();
  }

  /** 按档位设置速度倍率与帧间隔。 */
  private applyMotionProfile(): void {
    if (this.motion === 'slow') {
      this.speedScale = 0.6;
      this.minFrame = 1 / 15;
    } else if (this.motion === 'fast') {
      this.speedScale = 1.5;
      this.minFrame = 1 / 30;
    } else {
      this.speedScale = 1;
      this.minFrame = 0.05;
    }
  }

  /** 切换背景动效档位：静止时停在一帧，其余档位恢复动画。 */
  setMotion(level: InterstellarMotion): void {
    // 页面每次重绘都会同步一次档位：档位没变且在正常播放时直接忽略，避免动画抖动。
    if (this.motion === level && (level === 'off' || this.running)) return;
    this.motion = level;
    this.applyMotionProfile();
    this.slowFrames = 0;
    this.stop();
    if (level === 'off') {
      // 静止：把交叉淡入淡出收尾，画一帧当前场景即可。
      this.phase = 'run';
      this.previous = null;
      this.transT = 0;
      this.drawFrame(0);
      return;
    }
    if (!document.hidden) this.start();
  }

  private resize(): void {
    // 按设备物理像素绘制：原先固定 0.75 倍再放大，线条明显发虚、还有颗粒感。
    this.DPR = Math.min(window.devicePixelRatio || 1, 2);
    this.W = window.innerWidth;
    this.H = window.innerHeight;
    this.canvas.width = Math.round(this.W * this.DPR);
    this.canvas.height = Math.round(this.H * this.DPR);
    this.ctx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    this.FOCAL = Math.min(this.W, this.H) * 0.95;
  }

  private pickIndex(): number {
    const now = performance.now();
    if (!this.bag.length) {
      this.bag = this.scenes.map((_, i) => i);
      for (let i = this.bag.length - 1; i > 0; i -= 1) {
        const j = (Math.random() * (i + 1)) | 0;
        const t = this.bag[i];
        this.bag[i] = this.bag[j];
        this.bag[j] = t;
      }
    }
    let hit = -1;
    for (let i = 0; i < this.bag.length; i += 1) {
      const key = this.bag[i];
      if (key === this.currentIndex) continue;
      const used = this.lastUsed.get(key);
      if (used !== undefined && now - used < REPEAT_COOLDOWN) continue;
      hit = i;
      break;
    }
    if (hit < 0) {
      let best = Infinity;
      let bestIndex = 0;
      for (let i = 0; i < this.bag.length; i += 1) {
        const key = this.bag[i];
        if (key === this.currentIndex) continue;
        const used = this.lastUsed.get(key) ?? 0;
        if (used < best) {
          best = used;
          bestIndex = i;
        }
      }
      hit = bestIndex;
    }
    const chosen = this.bag.splice(hit, 1)[0];
    this.lastUsed.set(chosen, now);
    return chosen;
  }

  private nextScene(): void {
    this.previous = this.current;
    if (this.previous) this.previousAge = this.age;
    const index = this.pickIndex();
    this.currentIndex = index;
    this.current = this.scenes[index].make();
    this.age = 0;
    this.life = rnd(14, 18);
    this.phase = 'trans';
    this.transT = 0;
  }

  private start(): void {
    if (this.running) return;
    // 即便选择「静止」也要先有一个场景：启动时直接随机生成一帧可用画面。
    if (!this.current) {
      const index = this.pickIndex();
      this.currentIndex = index;
      this.current = this.scenes[index].make();
      this.life = rnd(14, 18);
    }
    if (this.motion === 'off') {
      this.phase = 'run';
      this.previous = null;
      this.transT = 0;
      this.drawFrame(0);
      return;
    }
    this.running = true;
    this.slowFrames = 0;
    this.lastFrame = performance.now();
    const loop = (now: number): void => {
      if (!this.running) return;
      const dt = Math.min((now - this.lastFrame) / 1000, 0.1);
      // 按档位限制帧率：背景不需要满帧，省电且减少 WebView 绘制压力。
      if (dt >= this.minFrame) {
        this.lastFrame = now;
        const started = performance.now();
        this.drawFrame(dt);
        // 设备太慢时停在最后一帧，宁可静止也不要触发系统 ANR。
        this.slowFrames = performance.now() - started > 120 ? this.slowFrames + 1 : 0;
        if (this.slowFrames >= 3) {
          this.stop();
          return;
        }
      }
      this.raf = window.requestAnimationFrame(loop);
    };
    this.raf = window.requestAnimationFrame(loop);
  }

  private stop(): void {
    this.running = false;
    if (this.raf) window.cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** 停止动画并移除画布（诊断 / 低性能设备降级用）。 */
  dispose(): void {
    this.stop();
    this.canvas.remove();
  }

  private drawFrame(dt: number): void {
    const ctx = this.ctx;
    // 场景运动按档位缩放；切换计时也一起缩放，舒缓模式换场景更慢、快速模式更利落。
    const mdt = dt * this.speedScale;
    ctx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.bg;
    ctx.fillRect(0, 0, this.W, this.H);

    const oldPainter = createPainter(ctx, this.ink);
    const newPainter = createPainter(ctx, this.ink);
    const fxPainter = createPainter(ctx, this.ink);
    let t = 0;
    let ease = 1;
    if (this.phase === 'trans') {
      t = clamp(this.transT / CROSSFADE, 0, 1);
      ease = t * t * (3 - 2 * t);
    }

    if (this.previous) {
      ctx.globalAlpha = 1 - ease;
      this.previous.draw(this.previousAge, mdt, oldPainter);
      this.previousAge += mdt * 0.3;
    }
    if (this.current) {
      ctx.globalAlpha = ease;
      this.current.draw(this.age, mdt, newPainter);
    }
    ctx.globalAlpha = 1;
    if (this.previous) {
      ctx.globalAlpha = 1 - ease;
      oldPainter.flush();
    }
    ctx.globalAlpha = ease;
    newPainter.flush();
    ctx.globalAlpha = 1;

    if (this.phase === 'trans') {
      // 过渡中段轻微压暗，避免两层叠加显乱。
      const dip = 0.26 * Math.sin(Math.PI * t);
      if (dip > 0.005) {
        ctx.fillStyle = `rgba(${this.bg === '#0a0a0a' ? '0,0,0' : '244,244,245'},${dip})`;
        ctx.fillRect(0, 0, this.W, this.H);
      }
      // 克制的跃迁光轨
      const k = 0.32 * Math.sin(Math.PI * t);
      if (k > 0.01) {
        const radiusBase = Math.min(this.W, this.H);
        for (let i = 0; i < 90; i += 1) {
          const a = (i / 90) * Math.PI * 2 + this.age * 0.02;
          const r0 = radiusBase * (0.08 + ((i * 37) % 100) / 100 * 0.25);
          const r1 = r0 + radiusBase * 0.42 * k;
          fxPainter.line(
            [this.W / 2 + Math.cos(a) * r0, this.H / 2 + Math.sin(a) * r0, 0, 1],
            [this.W / 2 + Math.cos(a) * r1, this.H / 2 + Math.sin(a) * r1, 0, 1],
            k * 0.8,
            1,
          );
        }
        fxPainter.flush();
        ctx.globalAlpha = 1;
      }
    }

    this.age += mdt;
    if (this.phase === 'trans') {
      this.transT += mdt;
      if (this.transT >= CROSSFADE) {
        this.phase = 'run';
        this.previous = null;
        this.transT = 0;
      }
    } else if (this.age >= this.life) {
      this.nextScene();
    }
  }
}

let instance: InterstellarBackground | null = null;

/** 切换背景动效档位（设置页「背景动效」）。 */
export function setInterstellarMotion(level: InterstellarMotion): void {
  document.documentElement.dataset.bgMotion = level;
  instance?.setMotion(level);
}

/** 启动全局星际背景（幂等）。 */
export function startInterstellarBackground(): void {
  if (instance) return;
  try {
    instance = new InterstellarBackground();
    instance.mount();
    // 便于运行时诊断 / 手动关闭动画（调试通道）。
    (window as unknown as { __epBg?: InterstellarBackground }).__epBg = instance;
  } catch {
    instance = null;
  }
}

/* ============================ 歌词区宇宙特效 ============================ */

interface LyricMeteor {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  age: number;
  width: number;
}

interface LyricSpark {
  a: number;
  r: number;
  v: number;
  size: number;
  life: number;
  age: number;
}

/** 歌词区专属特效：持续流星雨 + 每次换行的星尘爆发，单色线条跟随主题。 */
class LyricFxLayer {
  readonly host: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private W = 0;
  private H = 0;
  private DPR = 1;
  private meteors: LyricMeteor[] = [];
  private sparks: LyricSpark[] = [];
  private dust: { x: number; y: number; p: number; s: number }[] = [];
  private spawnIn = rnd(0.2, 1);
  private clock = 0;
  private burstAge = Infinity;
  private raf = 0;
  private last = 0;
  private running = false;
  private cleared = false;

  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ep-lyric-fx';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;';
    const ctx = this.canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('canvas 2d unavailable');
    this.ctx = ctx;
    // 画布放在歌词滚动层之前：特效在文字背后，且不拦截触摸与滚动。
    host.insertBefore(this.canvas, host.firstChild);
    this.resize();
    this.start();
  }

  /** 破坏动画循环并移除画布。 */
  dispose(): void {
    this.running = false;
    if (this.raf) window.cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.canvas.remove();
  }

  /** 换行时放一次星尘爆发（大爆炸）。 */
  pulse(): void {
    if (!this.running) return;
    this.burstAge = 0;
    for (let i = 0; i < 60; i += 1) {
      this.sparks.push({
        a: rnd(0, Math.PI * 2),
        r: rnd(2, 14),
        v: rnd(34, 150),
        size: rnd(0.7, 1.6),
        life: rnd(1.1, 1.9),
        age: 0,
      });
    }
  }

  private motion(): string {
    return document.documentElement.dataset.bgMotion || 'normal';
  }

  private frameGap(): number {
    const motion = this.motion();
    if (motion === 'slow') return 1 / 16;
    if (motion === 'fast') return 1 / 48;
    return 1 / 30;
  }

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    this.DPR = Math.min(window.devicePixelRatio || 1, 2);
    this.W = rect.width;
    this.H = rect.height;
    this.canvas.width = Math.round(this.W * this.DPR);
    this.canvas.height = Math.round(this.H * this.DPR);
    this.ctx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    this.dust = Array.from({ length: 24 }, () => ({
      x: Math.random() * this.W,
      y: Math.random() * this.H,
      p: rnd(0, Math.PI * 2),
      s: rnd(0.6, 1.5),
    }));
  }

  private start(): void {
    if (this.running || !this.host.isConnected) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number): void => {
      if (!this.running) return;
      this.raf = window.requestAnimationFrame(loop);
      if (document.hidden) return;
      if (this.motion() === 'off') {
        // 静止档：歌词区不跑动画，清掉残留的一帧。
        if (!this.cleared) {
          this.cleared = true;
          this.ctx.clearRect(0, 0, this.W, this.H);
        }
        return;
      }
      this.cleared = false;
      const dt = (now - this.last) / 1000;
      if (dt < this.frameGap()) return;
      this.last = now;
      this.syncSize();
      if (this.W < 40 || this.H < 40) return;
      this.draw(Math.min(dt, 0.1));
    };
    this.raf = window.requestAnimationFrame(loop);
  }

  /** 面板尺寸变化（旋转 / 布局切换）时重建画布缓冲。 */
  private syncSize(): void {
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    if (Math.abs(width - this.W) > 1 || Math.abs(height - this.H) > 1) {
      this.meteors = [];
      this.sparks = [];
      this.resize();
    }
  }

  private draw(dt: number): void {
    const ctx = this.ctx;
    const light = document.documentElement.dataset.theme === 'light';
    const ink = light ? '10,10,10' : '255,255,255';
    const gain = light ? 0.72 : 1;
    const { W, H } = this;
    ctx.clearRect(0, 0, W, H);
    this.clock += dt;

    // 静态星尘：缓慢明暗呼吸，给歌词区一点底噪般的宇宙感。
    for (const d of this.dust) {
      const alpha = (0.1 + 0.09 * Math.sin(this.clock * 1.3 + d.p)) * gain;
      ctx.fillStyle = `rgba(${ink},${alpha.toFixed(3)})`;
      ctx.fillRect(d.x, d.y, d.s, d.s);
    }

    // 流星雨：从右上向左下掠过，长短与亮度随机。
    this.spawnIn -= dt;
    if (this.spawnIn <= 0 && this.meteors.length < 7) {
      this.spawnIn = rnd(0.35, 1.1);
      this.meteors.push({
        x: rnd(-W * 0.1, W * 1.15),
        y: rnd(-H * 0.25, H * 0.1),
        vx: -rnd(70, 190),
        vy: rnd(110, 250),
        life: rnd(0.9, 1.7),
        age: 0,
        width: Math.random() < 0.3 ? 1.3 : 0.8,
      });
    }
    ctx.lineCap = 'round';
    this.meteors = this.meteors.filter((m) => {
      m.age += dt;
      if (m.age >= m.life) return false;
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      const fade = Math.sin((m.age / m.life) * Math.PI);
      ctx.strokeStyle = `rgba(${ink},${(fade * 0.4 * gain).toFixed(3)})`;
      ctx.lineWidth = m.width;
      ctx.beginPath();
      ctx.moveTo(m.x - m.vx * 0.22, m.y - m.vy * 0.22);
      ctx.lineTo(m.x, m.y);
      ctx.stroke();
      return true;
    });

    // 行星尘爆发：换行瞬间从歌词中心向外扩散，1.9 秒内淡出。
    if (this.burstAge < 2) {
      this.burstAge += dt;
      const cx = W / 2;
      const cy = H / 2;
      // 极细的冲击波圆环
      if (this.burstAge < 1.2) {
        const t = this.burstAge / 1.2;
        ctx.strokeStyle = `rgba(${ink},${((1 - t) * 0.2 * gain).toFixed(3)})`;
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(cx, cy, 12 + t * Math.min(W, H) * 0.62, 0, Math.PI * 2);
        ctx.stroke();
      }
      this.sparks = this.sparks.filter((s) => {
        s.age += dt;
        if (s.age >= s.life) return false;
        const t = s.age / s.life;
        const r = s.r + s.v * s.age;
        const alpha = (1 - t) * (1 - t) * 0.5 * gain;
        const x = cx + Math.cos(s.a) * r;
        const y = cy + Math.sin(s.a) * r * 0.72;
        const px = cx + Math.cos(s.a) * (r - s.v * 0.05);
        const py = cy + Math.sin(s.a) * (r - s.v * 0.05) * 0.72;
        ctx.strokeStyle = `rgba(${ink},${alpha.toFixed(3)})`;
        ctx.lineWidth = s.size;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(x, y);
        ctx.stroke();
        return true;
      });
    }
  }
}

let lyricFxLayers: LyricFxLayer[] = [];

/** 挂载歌词区特效（每次页面重建后调用，已存在的实例复用）。 */
export function mountLyricFx(): void {
  lyricFxLayers = lyricFxLayers.filter((layer) => {
    if (layer.host.isConnected) return true;
    layer.dispose();
    return false;
  });
  document.querySelectorAll<HTMLElement>('.ly-showcase').forEach((host) => {
    if (lyricFxLayers.some((layer) => layer.host === host)) return;
    const rect = host.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    try {
      lyricFxLayers.push(new LyricFxLayer(host));
    } catch {
      /* 画布不可用时只保留纯文字歌词 */
    }
  });
}

/** 歌词换行时放一次宇宙大爆炸特效。 */
export function pulseLyricFx(): void {
  lyricFxLayers.forEach((layer) => layer.pulse());
}
