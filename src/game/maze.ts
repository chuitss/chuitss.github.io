import { MapSizePreset, MazeCell, MazeData, PowerupItem, TankState, WallRect } from './types';

export const CELL_SIZE = 84;
export const WALL_THICKNESS = 8;

const MAP_DIMENSIONS: Record<MapSizePreset, { cols: number; rows: number }> = {
  small: { cols: 8, rows: 6 },
  medium: { cols: 10, rows: 7 },
  large: { cols: 12, rows: 8 },
};

export function createRng(seed?: number): () => number {
  let s = seed ?? Math.floor(Math.random() * 2147483647);
  if (s <= 0) s = 1337;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

export function generateMaze(preset: MapSizePreset = 'medium', seed?: number): MazeData {
  const rng = createRng(seed);
  const { cols, rows } = MAP_DIMENSIONS[preset];
  const cells: MazeCell[] = [];

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      cells.push({
        col,
        row,
        walls: { top: true, right: true, bottom: true, left: true },
      });
    }
  }

  const idx = (c: number, r: number) => r * cols + c;
  const visited = new Uint8Array(cols * rows);
  const stack: Array<{ col: number; row: number }> = [];

  const startCol = Math.floor(rng() * cols);
  const startRow = Math.floor(rng() * rows);
  visited[idx(startCol, startRow)] = 1;
  stack.push({ col: startCol, row: startRow });

  const dirs = [
    { dc: 0, dr: -1, wall: 'top' as const, opp: 'bottom' as const },
    { dc: 1, dr: 0, wall: 'right' as const, opp: 'left' as const },
    { dc: 0, dr: 1, wall: 'bottom' as const, opp: 'top' as const },
    { dc: -1, dr: 0, wall: 'left' as const, opp: 'right' as const },
  ];

  // Randomized DFS spanning tree so all cells are guaranteed reachable
  while (stack.length > 0) {
    const curr = stack[stack.length - 1];
    const neighbors: Array<{ nc: number; nr: number; wall: 'top' | 'right' | 'bottom' | 'left'; opp: 'top' | 'right' | 'bottom' | 'left' }> = [];

    for (const d of dirs) {
      const nc = curr.col + d.dc;
      const nr = curr.row + d.dr;
      if (nc >= 0 && nc < cols && nr >= 0 && nr < rows && !visited[idx(nc, nr)]) {
        neighbors.push({ nc, nr, wall: d.wall, opp: d.opp });
      }
    }

    if (neighbors.length === 0) {
      stack.pop();
    } else {
      const pick = neighbors[Math.floor(rng() * neighbors.length)];
      cells[idx(curr.col, curr.row)].walls[pick.wall] = false;
      cells[idx(pick.nc, pick.nr)].walls[pick.opp] = false;
      visited[idx(pick.nc, pick.nr)] = 1;
      stack.push({ col: pick.nc, row: pick.nr });
    }
  }

  // Braid maze slightly (~22% of interior walls opened) to create tactical loops and flanking routes
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cell = cells[idx(col, row)];
      if (col < cols - 1 && cell.walls.right && rng() < 0.22) {
        cell.walls.right = false;
        cells[idx(col + 1, row)].walls.left = false;
      }
      if (row < rows - 1 && cell.walls.bottom && rng() < 0.22) {
        cell.walls.bottom = false;
        cells[idx(col, row + 1)].walls.top = false;
      }
    }
  }

  const walls = buildWallRects(cols, rows, cells, CELL_SIZE, WALL_THICKNESS);

  return {
    cols,
    rows,
    cellSize: CELL_SIZE,
    wallThickness: WALL_THICKNESS,
    width: cols * CELL_SIZE,
    height: rows * CELL_SIZE,
    cells,
    walls,
  };
}

function buildWallRects(
  cols: number,
  rows: number,
  cells: MazeCell[],
  cellSize: number,
  t: number
): WallRect[] {
  const halfT = t / 2;
  const rects: WallRect[] = [];
  const idx = (c: number, r: number) => r * cols + c;

  // Outer perimeter (inset inside [0, width] x [0, height])
  const totalW = cols * cellSize;
  const totalH = rows * cellSize;
  rects.push({ x: 0, y: 0, w: totalW, h: t }); // top border
  rects.push({ x: 0, y: totalH - t, w: totalW, h: t }); // bottom border
  rects.push({ x: 0, y: 0, w: t, h: totalH }); // left border
  rects.push({ x: totalW - t, y: 0, w: t, h: totalH }); // right border

  // Merge contiguous horizontal interior wall segments
  for (let row = 0; row < rows - 1; row++) {
    let runStart = -1;
    for (let col = 0; col < cols; col++) {
      const hasWall = cells[idx(col, row)].walls.bottom;
      if (hasWall && runStart === -1) {
        runStart = col;
      }
      if ((!hasWall || col === cols - 1) && runStart !== -1) {
        const endCol = hasWall && col === cols - 1 ? col : col - 1;
        const x = runStart * cellSize - halfT;
        const w = (endCol - runStart + 1) * cellSize + t;
        const y = (row + 1) * cellSize - halfT;
        rects.push({ x: Math.max(0, x), y, w: Math.min(totalW - Math.max(0, x), w), h: t });
        runStart = -1;
      }
    }
  }

  // Merge contiguous vertical interior wall segments
  for (let col = 0; col < cols - 1; col++) {
    let runStart = -1;
    for (let row = 0; row < rows; row++) {
      const hasWall = cells[idx(col, row)].walls.right;
      if (hasWall && runStart === -1) {
        runStart = row;
      }
      if ((!hasWall || row === rows - 1) && runStart !== -1) {
        const endRow = hasWall && row === rows - 1 ? row : row - 1;
        const y = runStart * cellSize - halfT;
        const h = (endRow - runStart + 1) * cellSize + t;
        const x = (col + 1) * cellSize - halfT;
        rects.push({ x, y: Math.max(0, y), w: t, h: Math.min(totalH - Math.max(0, y), h) });
        runStart = -1;
      }
    }
  }

  return rects;
}

export function getCellCenter(maze: MazeData, col: number, row: number): { x: number; y: number } {
  return {
    x: (col + 0.5) * maze.cellSize,
    y: (row + 0.5) * maze.cellSize,
  };
}

export function worldToCell(maze: MazeData, x: number, y: number): { col: number; row: number } {
  const col = Math.max(0, Math.min(maze.cols - 1, Math.floor(x / maze.cellSize)));
  const row = Math.max(0, Math.min(maze.rows - 1, Math.floor(y / maze.cellSize)));
  return { col, row };
}

export function getOpenHeadingForCell(maze: MazeData, col: number, row: number, rng: () => number): number {
  const cell = maze.cells[row * maze.cols + col];
  const openAngles: number[] = [];
  if (!cell.walls.right) openAngles.push(0);
  if (!cell.walls.bottom) openAngles.push(Math.PI / 2);
  if (!cell.walls.left) openAngles.push(Math.PI);
  if (!cell.walls.top) openAngles.push(-Math.PI / 2);
  if (openAngles.length === 0) return 0;
  return openAngles[Math.floor(rng() * openAngles.length)];
}

export function findSpawnPositions(
  maze: MazeData,
  count: number,
  seed?: number
): Array<{ col: number; row: number; x: number; y: number; angle: number }> {
  const rng = createRng(seed);
  // Candidate quadrant corners + random interior cells to maximize separation
  const allCells: Array<{ col: number; row: number }> = [];
  for (let r = 0; r < maze.rows; r++) {
    for (let c = 0; c < maze.cols; c++) {
      allCells.push({ col: c, row: r });
    }
  }

  // Shuffle candidate order
  for (let i = allCells.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [allCells[i], allCells[j]] = [allCells[j], allCells[i]];
  }

  const chosen: Array<{ col: number; row: number }> = [];
  // Pick first near a corner quadrant for well-spaced spawns
  const cornerSeeds = [
    { col: 0, row: 0 },
    { col: maze.cols - 1, row: maze.rows - 1 },
    { col: maze.cols - 1, row: 0 },
    { col: 0, row: maze.rows - 1 },
  ];

  // Slightly jitter corner seeds by 0-1 cell
  const firstSeed = cornerSeeds[Math.floor(rng() * cornerSeeds.length)];
  chosen.push({
    col: Math.max(0, Math.min(maze.cols - 1, firstSeed.col + (firstSeed.col === 0 ? (rng() < 0.5 ? 1 : 0) : (rng() < 0.5 ? -1 : 0)))),
    row: Math.max(0, Math.min(maze.rows - 1, firstSeed.row + (firstSeed.row === 0 ? (rng() < 0.5 ? 1 : 0) : (rng() < 0.5 ? -1 : 0)))),
  });

  // Greedy farthest-point sampling for remaining tanks
  while (chosen.length < count) {
    let bestCell = allCells[0];
    let bestMinDist = -1;

    for (const cand of allCells) {
      if (chosen.some((p) => p.col === cand.col && p.row === cand.row)) continue;
      let minDist = Infinity;
      for (const p of chosen) {
        const dx = cand.col - p.col;
        const dy = cand.row - p.row;
        const d = dx * dx + dy * dy;
        if (d < minDist) minDist = d;
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        bestCell = cand;
      }
    }
    chosen.push(bestCell);
  }

  return chosen.map((c) => {
    const center = getCellCenter(maze, c.col, c.row);
    const angle = getOpenHeadingForCell(maze, c.col, c.row, rng);
    return { col: c.col, row: c.row, x: center.x, y: center.y, angle };
  });
}

export function findSafePowerupCell(
  maze: MazeData,
  tanks: TankState[],
  existingPowerups: PowerupItem[],
  minDistancePx = 220,
  rng: () => number = Math.random
): { col: number; row: number; x: number; y: number } | null {
  const livingTanks = tanks.filter((t) => t.alive);
  const safeCandidates: Array<{ col: number; row: number; minDist: number }> = [];
  const fallbackCandidates: Array<{ col: number; row: number; minDist: number }> = [];

  for (let row = 0; row < maze.rows; row++) {
    for (let col = 0; col < maze.cols; col++) {
      if (existingPowerups.some((p) => p.col === col && p.row === row)) continue;
      const center = getCellCenter(maze, col, row);
      let minDist = Infinity;
      for (const tank of livingTanks) {
        const d = Math.hypot(center.x - tank.x, center.y - tank.y);
        if (d < minDist) minDist = d;
      }
      if (minDist >= minDistancePx) {
        safeCandidates.push({ col, row, minDist });
      }
      fallbackCandidates.push({ col, row, minDist });
    }
  }

  if (safeCandidates.length > 0) {
    const pick = safeCandidates[Math.floor(rng() * safeCandidates.length)];
    const center = getCellCenter(maze, pick.col, pick.row);
    return { col: pick.col, row: pick.row, x: center.x, y: center.y };
  }

  if (fallbackCandidates.length > 0) {
    fallbackCandidates.sort((a, b) => b.minDist - a.minDist);
    const topSlice = fallbackCandidates.slice(0, Math.min(3, fallbackCandidates.length));
    const pick = topSlice[Math.floor(rng() * topSlice.length)];
    const center = getCellCenter(maze, pick.col, pick.row);
    return { col: pick.col, row: pick.row, x: center.x, y: center.y };
  }

  return null;
}

export function findBfsNextCell(
  maze: MazeData,
  fromCol: number,
  fromRow: number,
  toCol: number,
  toRow: number
): { col: number; row: number } {
  if (fromCol === toCol && fromRow === toRow) {
    return { col: toCol, row: toRow };
  }
  const total = maze.cols * maze.rows;
  const idx = (c: number, r: number) => r * maze.cols + c;
  const parent = new Int32Array(total).fill(-1);
  const visited = new Uint8Array(total);

  const start = idx(fromCol, fromRow);
  const goal = idx(toCol, toRow);
  const queue: number[] = [start];
  visited[start] = 1;

  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === goal) break;
    const c = curr % maze.cols;
    const r = Math.floor(curr / maze.cols);
    const cell = maze.cells[curr];

    const neighbors: Array<{ nc: number; nr: number; blocked: boolean }> = [
      { nc: c, nr: r - 1, blocked: cell.walls.top },
      { nc: c + 1, nr: r, blocked: cell.walls.right },
      { nc: c, nr: r + 1, blocked: cell.walls.bottom },
      { nc: c - 1, nr: r, blocked: cell.walls.left },
    ];

    for (const n of neighbors) {
      if (n.blocked || n.nc < 0 || n.nc >= maze.cols || n.nr < 0 || n.nr >= maze.rows) continue;
      const ni = idx(n.nc, n.nr);
      if (!visited[ni]) {
        visited[ni] = 1;
        parent[ni] = curr;
        queue.push(ni);
      }
    }
  }

  if (!visited[goal]) {
    return { col: fromCol, row: fromRow };
  }

  let step = goal;
  while (parent[step] !== -1 && parent[step] !== start) {
    step = parent[step];
  }
  return {
    col: step % maze.cols,
    row: Math.floor(step / maze.cols),
  };
}
