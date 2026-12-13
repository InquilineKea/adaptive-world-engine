/** Browser entry: registers games, sprites and editors, then mounts the instrument. */
import './games';
import './render/sprites';
import './ui/editors/develop';
import './ui/editors/evolve';
import './ui/editors/geometry';
import './ui/editors/entities';
import './ui/editors/operators';
import './ui/editors/behavior';
import './ui/editors/experiments';
import './analysis/geometry';
import './analysis/transport';
import './analysis/percolation';
import './analysis/pseudo';
import './analysis/hodge';
import '../examples/tidepool'; // the worked extension example from docs/EXTENDING.md
import { App } from './ui/app';

const app = new App(document.getElementById('app')!);
// exposed for the console and for scripted checks
(window as any).awe = app;
