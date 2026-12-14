'use strict';

const { read, write, s, n, i, b, any, list, obj, pick } = require('./schema');

const nodes = list(s);
const TOOLS = [
  read('scene_info', 'Version, license, hip file, unsaved changes, fps, frame range, node counts per context.'),
  read('get_network', 'Node graph under a path: types, flags, connections, errors, notes.', { path: s, depth: i, max_nodes: i, include_locked_hdas: b, include_notes: b }),
  read('get_node', 'One node: non-default parameters (or all), expressions, errors, inputs, outputs.', { 'path!': s, all_parms: b }),
  read('get_geometry', 'Cooked geometry: counts, bounding box, attribute statistics, groups.', { 'path!': s, sample_points: i, max_elements: i, max_unique: i }),
  read('find_nodes', 'Find nodes by name and type patterns.', { root: s, name_pattern: s, type_pattern: s, max_results: i, include_locked_hdas: b }),
  read('get_selection', 'Selected nodes, open network paths, viewer cameras.'),
  read('get_errors', 'Nodes reporting errors or warnings.', { root: s, include_warnings: b, max_results: i }),
  read('list_node_types', 'Node types of a category (Sop, Object, Dop, Lop, Top, Driver...).', { category: s, pattern: s, max_results: i }),
  read('get_node_type_parms', 'Exact parameter names of a node type.', { 'category!': s, 'type_name!': s, max_parms: i }),
  read('capture_viewport', 'Picture of the Scene Viewer.', { width: i, height: i, frame: n }),
  read('usd_stage_info', 'Solaris: prims, cameras, lights, materials and render settings of a LOP stage.', { 'path!': s, max_prims: i }),
  read('usd_prim_info', 'Solaris: attributes, relationships and variants of one prim.', { 'path!': s, 'prim!': s }),
  read('list_render_nodes', 'Every render and cache node with its output folder.', { root: s }),
  read('top_status', 'TOPs: state of the work items.', { 'path!': s }),
  read('render_job', 'Progress of a background render or simulation.', { 'job_id!': s }),
  read('render_jobs', 'All background jobs of this session.'),
  read('render_cancel', 'Stop a background job.', { 'job_id!': s }),
  read('top_cancel', 'TOPs: stop the cook.', { 'path!': s }),

  write('create_node', 'Create a node, wire it and set parameters. A parm value may be {"expr":"...","lang":"hscript"|"python"}.', { 'parent!': s, 'node_type!': s, name: s, inputs: nodes, parms: obj, position: list(n), display: b }),
  write('set_parms', 'Set parameters of a node.', { 'path!': s, 'parms!': obj }),
  write('connect_nodes', 'Wire a node into another (source "" disconnects).', { source: s, 'target!': s, input_index: i, output_index: i }),
  write('set_flags', 'Display, render, bypass and template flags.', { 'path!': s, display: b, render: b, bypass: b, template: b }),
  write('rename_node', 'Rename a node.', { 'path!': s, 'new_name!': s }),
  write('delete_nodes', 'Delete nodes. Without confirm=true it only previews.', { 'paths!': nodes, confirm: b }),
  write('layout_children', 'Tidy the layout of a network.', { 'path!': s }),
  write('create_wrangle', 'Attribute Wrangle with VEX, cooked, with its errors.', { 'parent!': s, 'snippet!': s, name: s, input_node: s, run_over: pick('detail', 'primitive', 'point', 'vertex', 'number'), display: b }),
  write('cook_node', 'Cook a node and report time, errors and warnings.', { 'path!': s, force: b }),
  write('set_frame', 'Move the playbar.', { 'frame!': n }),
  write('render_start', 'Render a ROP or cache a simulation in the background (Houdini stays usable). Returns a job_id.', { 'path!': s, start: n, end: n, step: n }),
  write('render_rop', 'Render in the open Houdini. Blocks its interface: only for very short renders.', { 'path!': s, start: n, end: n, step: n }),
  write('top_cook', 'TOPs: cook without blocking Houdini.', { 'path!': s }),
  write('create_hda', 'Turn a subnet into a Digital Asset.', { 'path!': s, 'type_name!': s, label: s, hda_file: s, version: s, min_inputs: i, max_inputs: i }),
  write('save_hip', 'Save the hip file. Without confirm=true it only previews.', { path: s, confirm: b }),
  write('execute_python', 'LAST RESORT: run Python in Houdini (hou). Assign `result`. One undo step, rolled back on error.', { 'code!': s }),
];

const INSTRUCTIONS = [
  'Tu pilotes le Houdini ouvert sur le PC de l’utilisateur.',
  'Regarde avant d’agir : `scene_info`, puis `get_network`, `get_node` et `get_geometry`. Le graphe de nœuds est la scène.',
  'Vérifie les noms de paramètres avec `get_node_type_parms` avant `set_parms` ou `create_node`.',
  'Préfère les outils dédiés à `execute_python`. Chaque modification est annulable avec Ctrl+Z.',
  'Pour un rendu, un cache ou une simulation, utilise `render_start` puis `render_job` : `render_rop` bloque Houdini.',
  '`delete_nodes` et `save_hip` ne font qu’un aperçu sans confirm=true. Ne supprime ni n’enregistre rien sans que l’utilisateur l’ait demandé.',
];

module.exports = { TOOLS, INSTRUCTIONS };
