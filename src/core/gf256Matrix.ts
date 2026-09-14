// Matrix operations over GF(2^8), used to build and invert the
// Reed-Solomon generator matrix. Matrices are represented as
// number[][] (rows of byte values 0-255).

import { gfMul, gfDiv } from "./gf256";

export type Matrix = number[][];

export function identityMatrix(n: number): Matrix {
  const m: Matrix = [];
  for (let i = 0; i < n; i++) {
    m.push(new Array(n).fill(0));
    m[i][i] = 1;
  }
  return m;
}

/**
 * Vandermonde matrix with `rows` rows and `cols` columns, using distinct
 * nonzero x-values 1..rows. row i = [1, x_i, x_i^2, ..., x_i^(cols-1)].
 * Any square submatrix of a Vandermonde matrix built this way is
 * invertible (this is the standard MDS property Reed-Solomon relies on).
 */
export function vandermondeMatrix(rows: number, cols: number): Matrix {
  if (rows > 255) {
    throw new Error(`vandermondeMatrix: rows (${rows}) must be <= 255 for GF(256)`);
  }
  const m: Matrix = [];
  for (let i = 0; i < rows; i++) {
    const x = i + 1; // avoid 0 so every row is usable as a pivot
    const row = new Array(cols).fill(0);
    let power = 1;
    for (let j = 0; j < cols; j++) {
      row[j] = power;
      power = gfMul(power, x);
    }
    m.push(row);
  }
  return m;
}

/** Multiply two matrices over GF(256): (a: p x q) * (b: q x r) => p x r */
export function matMul(a: Matrix, b: Matrix): Matrix {
  const p = a.length;
  const q = a[0]?.length ?? 0;
  const r = b[0]?.length ?? 0;
  const out: Matrix = [];
  for (let i = 0; i < p; i++) {
    const row = new Array(r).fill(0);
    for (let k = 0; k < q; k++) {
      const aik = a[i][k];
      if (aik === 0) continue;
      const bRow = b[k];
      for (let j = 0; j < r; j++) {
        if (bRow[j] === 0) continue;
        row[j] ^= gfMul(aik, bRow[j]);
      }
    }
    out.push(row);
  }
  return out;
}

/** Invert a square matrix over GF(256) via Gauss-Jordan elimination. */
export function invertMatrix(input: Matrix): Matrix {
  const n = input.length;
  // augmented = [input | identity]
  const augmented: Matrix = input.map((row, i) => {
    const idRow = new Array(n).fill(0);
    idRow[i] = 1;
    return [...row, ...idRow];
  });

  for (let col = 0; col < n; col++) {
    // find a pivot row with nonzero entry in this column
    let pivotRow = -1;
    for (let r = col; r < n; r++) {
      if (augmented[r][col] !== 0) {
        pivotRow = r;
        break;
      }
    }
    if (pivotRow === -1) {
      throw new Error("invertMatrix: matrix is singular");
    }
    if (pivotRow !== col) {
      const tmp = augmented[col];
      augmented[col] = augmented[pivotRow];
      augmented[pivotRow] = tmp;
    }

    // normalize pivot row so augmented[col][col] === 1
    const pivotVal = augmented[col][col];
    if (pivotVal !== 1) {
      const row = augmented[col];
      for (let j = 0; j < row.length; j++) {
        row[j] = gfDiv(row[j], pivotVal);
      }
    }

    // eliminate this column from every other row
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = augmented[r][col];
      if (factor === 0) continue;
      const pivotRowVals = augmented[col];
      const targetRow = augmented[r];
      for (let j = 0; j < targetRow.length; j++) {
        targetRow[j] ^= gfMul(factor, pivotRowVals[j]);
      }
    }
  }

  return augmented.map((row) => row.slice(n));
}
