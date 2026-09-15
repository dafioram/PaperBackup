// Standard "unit square -> quadrilateral" projective mapping (the same
// math underlying most texture-mapping / planar-marker tracking code).
// Used by errorMap.ts to project an ideal QR module grid (u,v in [0,1])
// onto the actual pixel coordinates jsQR reported for a decoded symbol,
// so we can sample what the camera/scanner actually captured at each
// module position - not just trust that the decode succeeded.

export interface Point {
  x: number;
  y: number;
}

export interface Quad {
  topLeft: Point;
  topRight: Point;
  bottomRight: Point;
  bottomLeft: Point;
}

/** Solves Ax = b via Gaussian elimination with partial pivoting (plain floating point, not GF(256)). */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivotRow][col])) pivotRow = r;
    }
    if (Math.abs(M[pivotRow][col]) < 1e-12) {
      throw new Error("solveLinearSystem: matrix is singular or near-singular");
    }
    [M[col], M[pivotRow]] = [M[pivotRow], M[col]];

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col] / M[col][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  return M.map((row, i) => row[n] / row[i]);
}

export interface Homography {
  /** Maps (u, v) in [0,1] x [0,1] to a pixel coordinate inside the quadrilateral. */
  map(u: number, v: number): Point;
}

/**
 * Builds the projective transform taking unit-square corners
 * (0,0),(1,0),(1,1),(0,1) to the given quad's topLeft/topRight/bottomRight/bottomLeft.
 */
export function unitSquareToQuad(quad: Quad): Homography {
  const pts = [quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft];
  const uv: [number, number][] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];

  // x = (a*u + b*v + c) / (g*u + h*v + 1), y = (d*u + e*v + f) / (g*u + h*v + 1)
  // -> 8 linear equations in [a,b,c,d,e,f,g,h] from the 4 correspondences.
  const A: number[][] = [];
  const bVec: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = uv[i];
    const { x, y } = pts[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
    bVec.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
    bVec.push(y);
  }

  const [a, b, c, d, e, f, g, h] = solveLinearSystem(A, bVec);

  return {
    map(u: number, v: number): Point {
      const w = g * u + h * v + 1;
      return { x: (a * u + b * v + c) / w, y: (d * u + e * v + f) / w };
    },
  };
}
