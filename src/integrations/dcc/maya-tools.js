'use strict';

const { read, write, s, n, i, b, any, vec, list, obj, pick } = require('./schema');

const LIGHTS = ['directional', 'point', 'spot', 'area', 'ambient', 'volume', 'ai_area', 'ai_skydome', 'ai_photometric', 'ai_mesh'];
const MATERIALS = ['standardSurface', 'aiStandardSurface', 'lambert', 'blinn', 'phong', 'surfaceShader', 'aiStandardHair', 'aiFlat', 'aiShadowMatte', 'aiToon', 'aiCarPaint'];
const lightValues = { color: vec, intensity: n, exposure: n, samples: i, attributes: obj };

const TOOLS = [
  // Looking at the scene
  read('scene_info', 'File path, units, up axis, node counts, unsaved state.'),
  read('outliner', 'Outliner hierarchy, whole scene or under one node.', { root: s, max_depth: i, max_nodes: i }),
  read('node_info', 'One node: parent, children, transform, bounding box, materials, mesh stats.', { 'node!': s }),
  read('mesh_stats', 'Vertices, edges, faces, triangles, n-gons, non-manifold edges and UV sets.', { 'node!': s }),
  read('components', 'Details of vertices, edges or faces.', { 'node!': s, kind: pick('vertex', 'edge', 'face'), indices: list(i), limit: i }),
  read('get_attributes', 'Values of attributes (channel box by default).', { 'node!': s, attributes: list(s), keyable_only: b }),
  read('reference_images', 'Image planes and the files they point to.'),
  read('audit_names', 'Default names, duplicated names and empty groups.'),
  read('get_selection', 'What is selected in Maya.'),
  read('select', 'Select nodes (empty list clears).', { 'nodes!': list(s), add: b }),
  read('select_components', 'Select vertices, edges or faces.', { 'node!': s, 'kind!': pick('vertex', 'edge', 'face'), 'indices!': list(i) }),
  read('frame', 'Frame nodes (or everything) in the active viewport.', { nodes: list(s) }),
  read('screenshot', 'Picture of the active viewport, or of the Maya window.', { target: pick('viewport', 'window') }),
  read('pick_at', 'Select what is at a pixel of the viewport screenshot (origin top-left).', { 'x!': i, 'y!': i }),

  // Looking at the render setup
  read('render_info', 'Renderer, resolution, frame range, output, renderable cameras, color management, Arnold sampling and AOVs.'),
  read('check_render', 'Problems that would spoil a render: no camera or light, missing textures or HDRI, meshes without material.'),
  read('list_cameras', 'Cameras with lens, position, renderable flag and depth of field.'),
  read('list_lights', 'Lights with type, position, color, intensity and exposure.'),
  read('list_materials', 'Materials, their type and the objects using them.'),
  read('material_info', 'Values and connected textures of one material.', { 'material!': s }),
  read('list_aovs', 'Arnold AOVs (render passes).'),

  // Objects and animation
  write('create_primitive', 'Create a cube, sphere, cylinder, cone, plane, torus, disc or pyramid.', { 'shape!': pick('cube', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'disc', 'pyramid'), name: s, translate: vec, rotate: vec, scale: vec, options: obj }),
  write('transform', 'Move, rotate or scale a node (absolute, or relative=true).', { 'node!': s, translate: vec, rotate: vec, scale: vec, relative: b }),
  write('duplicate', 'Duplicate or instance a node.', { 'node!': s, name: s, translate: vec, instance: b }),
  write('delete', 'Delete nodes. Without confirm=true it only previews.', { 'nodes!': list(s), confirm: b }),
  write('set_attributes', 'Set any attributes of a node (numbers, booleans, strings, enum names, vectors).', { 'node!': s, 'attributes!': obj }),
  write('set_keyframes', 'Animate one attribute: keys = [[frame, value], ...].', { 'node!': s, 'attribute!': s, 'keys!': list(list(n)), tangent: pick('auto', 'linear', 'flat', 'step', 'spline') }),
  write('set_timeline', 'Current frame and playback range.', { current: n, start: n, end: n }),
  write('apply_plan', 'Rename, group and re-parent atomically (preview unless dry_run=false). Items: {"op":"create_group","name":N,"parent":P?}, {"op":"rename","node":N,"new_name":M}, {"op":"move","nodes":[...],"parent":P?}.', { 'operations!': list(obj), dry_run: b }),

  // Render settings
  write('set_render_settings', 'Renderer, resolution, frame range, image format and file prefix.', { renderer: s, width: i, height: i, start: n, end: n, step: n, image_format: pick('png', 'jpg', 'exr', 'tif', 'tga'), file_prefix: s }),
  write('set_arnold_settings', 'Arnold sampling and ray depth: camera_aa, diffuse, specular, transmission, sss, volume, diffuse_depth, specular_depth, transmission_depth, total_depth, adaptive, max_camera_aa, noise_threshold.', { settings: obj, device: pick('CPU', 'GPU') }),
  write('set_denoiser', 'Turn the Arnold denoiser on or off.', { enabled: b, kind: pick('oidn', 'optix') }),
  write('set_color_management', 'Color management, rendering space and view transform (e.g. ACES view names returned by this tool).', { enabled: b, view_transform: s, render_space: s }),
  write('add_aov', 'Add an Arnold render pass (diffuse, specular, Z, crypto_object...).', { 'name!': s }),
  write('remove_aov', 'Remove an Arnold render pass.', { 'name!': s }),

  // Cameras
  write('create_camera', 'New render camera, optionally aimed at a point.', { name: s, translate: vec, look_at: vec, focal_length: n, renderable: b }),
  write('set_camera', 'Lens, aim, renderable flag, depth of field and aperture.', { 'camera!': s, focal_length: n, renderable: b, depth_of_field: b, focus_distance: n, f_stop: n, look_at: vec, translate: vec }),
  write('frame_camera', 'Place a camera so the objects fill the picture.', { 'camera!': s, nodes: list(s), azimuth: n, elevation: n, margin: n }),
  write('create_turntable', 'Camera orbiting the objects once, with the frame range set to match.', { frames: i, camera_name: s, nodes: list(s), elevation: n, focal_length: n }),

  // Lights
  write('create_light', 'New light (Maya or Arnold).', { 'type!': pick(...LIGHTS), name: s, translate: vec, rotate: vec, look_at: vec, scale: vec, ...lightValues }),
  write('set_light', 'Change a light.', { 'light!': s, look_at: vec, ...lightValues }),
  write('three_point_lighting', 'Key, fill and rim lights sized to the objects.', { nodes: list(s), intensity: n, key_azimuth: n }),
  write('set_environment', 'Arnold sky dome from an HDRI file or a color.', { hdri: s, color: vec, intensity: n, exposure: n, rotation: n, camera_visible: b }),
  write('create_backdrop', 'Seamless studio floor and wall around the objects.', { nodes: list(s), color: vec, size: n }),

  // Materials
  write('create_material', 'New material, optionally assigned. values: color, metalness, roughness, specular, transmission, ior, emission, emission_color, opacity, subsurface, coat.', { type: pick(...MATERIALS), name: s, values: obj, assign_to: list(s) }),
  write('set_material', 'Change material values.', { 'material!': s, 'values!': obj }),
  write('assign_material', 'Assign a material to objects or faces.', { 'material!': s, 'nodes!': list(s) }),
  write('connect_texture', 'Plug an image file into color, roughness, metalness, normal, emission_color or opacity.', { 'material!': s, 'property!': s, 'path!': s, repeat: list(n) }),

  // Output
  write('render_preview', 'Render one small frame in the background and show it. The open Maya stays usable.', { camera: s, width: i, samples: i, frame: n }, { command: 'render_preview_start', wait: 'render_job' }),
  write('render_start', 'Final render of a frame range in the background (Maya stays usable). Returns a job_id.', { camera: s, start: n, end: n, width: i, height: i, output_dir: s, renderer: s, image_format: pick('png', 'jpg', 'exr', 'tif', 'tga'), samples: i, overwrite: b }),
  read('render_job', 'Progress of a background render; shows the finished frame.', { 'job_id!': s }),
  read('render_jobs', 'All background renders of this Maya session.'),
  read('render_cancel', 'Stop a background render.', { 'job_id!': s }),
  write('playblast', 'Viewport preview of the animation as PNG files.', { 'directory!': s, start: n, end: n, width: i, height: i, camera: s, overwrite: b }),
  write('export_scene', 'Export FBX, OBJ, Alembic or USD (whole scene or some nodes).', { 'path!': s, 'format!': pick('fbx', 'obj', 'alembic', 'usd'), nodes: list(s), start: n, end: n, overwrite: b }),
  write('save_scene', 'Save the scene. Without confirm=true it only previews.', { path: s, confirm: b, overwrite: b }),

  // Everything else
  write('undo', 'Undo the last change made by these tools.', {}, { command: 'undo_last' }),
  write('execute_python', 'LAST RESORT: run Python in Maya (cmds, mel, om). Put a value in `result`. One undo step.', { 'code!': s }),
];

const INSTRUCTIONS = [
  'Tu pilotes le Maya ouvert sur le PC de l’utilisateur.',
  'Regarde avant d’agir : `scene_info`, `outliner`, `node_info` ; pour le rendu `render_info` et `check_render`. Ne suppose jamais un nom.',
  'Préfère les outils dédiés à `execute_python`. Chaque modification est annulable avec `undo` (sauf enregistrement, export et rendu).',
  'Contrôle un résultat visuel avec `screenshot` (vue) ou `render_preview` (image Arnold) au lieu de le supposer.',
  'Les rendus finaux se lancent avec `render_start` (arrière-plan) puis se suivent avec `render_job`. Sans licence Arnold, les images ont un filigrane.',
  '`delete`, `save_scene` et `apply_plan` ne font qu’un aperçu par défaut. Ne supprime, n’écrase ni n’enregistre rien sans que l’utilisateur l’ait demandé.',
  'Les noms Maya ne peuvent ni commencer par un chiffre ni contenir d’espace.',
];

module.exports = { TOOLS, INSTRUCTIONS };
