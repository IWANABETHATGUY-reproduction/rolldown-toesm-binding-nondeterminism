import { value as direct } from './direct.js';
import { value as shared } from './a.js';
import './b.js';
console.log(JSON.stringify({ direct, shared }));
