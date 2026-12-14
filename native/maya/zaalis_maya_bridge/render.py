"""Rendering: settings, cameras, lights, materials, AOVs, playblast and background renders."""
import os
import sys
import tempfile
import time
import uuid

import maya.cmds as cmds

from . import jobs
from .ops import OpError, _require_gui, _resolve, _short
from .scene import _chunk, _output, get_value, set_value, undoable

LIGHTS = {
    "directional": "directionalLight", "point": "pointLight", "spot": "spotLight", "area": "areaLight",
    "ambient": "ambientLight", "volume": "volumeLight", "ai_area": "aiAreaLight",
    "ai_skydome": "aiSkyDomeLight", "ai_photometric": "aiPhotometricLight", "ai_mesh": "aiMeshLight",
}
MATERIALS = ("standardSurface", "aiStandardSurface", "lambert", "blinn", "phong", "surfaceShader",
             "aiStandardHair", "aiFlat", "aiShadowMatte", "aiToon", "aiCarPaint")
# Friendly property -> attribute names, first one that exists wins.
PROPERTIES = {
    "color": ("baseColor", "color", "outColor"),
    "metalness": ("metalness",),
    "roughness": ("specularRoughness",),
    "specular": ("specular",),
    "transmission": ("transmission",),
    "ior": ("specularIOR", "refractiveIndex"),
    "emission": ("emission",),
    "emission_color": ("emissionColor", "incandescence"),
    "opacity": ("opacity",),
    "subsurface": ("subsurface",),
    "coat": ("coat",),
}
SAMPLING = {
    "camera_aa": "AASamples", "diffuse": "GIDiffuseSamples", "specular": "GISpecularSamples",
    "transmission": "GITransmissionSamples", "sss": "GISssSamples", "volume": "GIVolumeSamples",
    "diffuse_depth": "GIDiffuseDepth", "specular_depth": "GISpecularDepth",
    "transmission_depth": "GITransmissionDepth", "total_depth": "GITotalDepth",
    "adaptive": "enableAdaptiveSampling", "max_camera_aa": "AASamplesMax", "noise_threshold": "AAAdaptiveThreshold",
}
FORMATS = {"png": 32, "jpg": 8, "exr": 51, "tif": 3, "tga": 19}
OUTPUT_NAME = "zaalis_maya_%s.png"


def _arnold():
    if not cmds.pluginInfo("mtoa", query=True, loaded=True):
        try:
            cmds.loadPlugin("mtoa", quiet=True)
        except Exception as exc:
            raise OpError("Arnold (mtoa) is not available: %s" % exc)
    if not cmds.objExists("defaultArnoldRenderOptions"):
        from mtoa.core import createOptions

        createOptions()


def _temp_png():
    return os.path.join(tempfile.gettempdir(), OUTPUT_NAME % uuid.uuid4().hex).replace("\\", "/")


def _camera_shape(camera):
    node = _resolve(camera)
    if cmds.nodeType(node) == "camera":
        return node
    shapes = cmds.listRelatives(node, shapes=True, type="camera", fullPath=True)
    if not shapes:
        raise OpError("Not a camera: %s" % node)
    return shapes[0]


def _transform_of(shape):
    return cmds.listRelatives(shape, parent=True, fullPath=True)[0]


# --------------------------------------------------------------------------- read
def list_cameras():
    out = []
    for shape in cmds.ls(type="camera", long=True) or []:
        node = _transform_of(shape)
        out.append({"name": _short(node), "shape": shape, "renderable": cmds.getAttr(shape + ".renderable"),
                    "focal_length": cmds.getAttr(shape + ".focalLength"),
                    "translate": get_value(node, "translate"), "rotate": get_value(node, "rotate"),
                    "depth_of_field": cmds.getAttr(shape + ".depthOfField")})
    return {"cameras": out}


def _all_lights():
    types = [t for t in LIGHTS.values() if t in cmds.allNodeTypes()]
    return cmds.ls(type=types, long=True) or []


def list_lights():
    out = []
    for shape in _all_lights():
        node = _transform_of(shape)
        item = {"name": _short(node), "type": cmds.nodeType(shape), "shape": shape,
                "translate": get_value(node, "translate"), "rotate": get_value(node, "rotate")}
        for attribute in ("color", "intensity", "aiExposure", "exposure", "aiSamples", "coneAngle"):
            if cmds.attributeQuery(attribute, node=shape, exists=True):
                item[attribute] = get_value(shape, attribute)
        out.append(item)
    return {"lights": out}


def _assigned(engine):
    return cmds.sets(engine, query=True) or []


def list_materials():
    out = []
    for engine in cmds.ls(type="shadingEngine") or []:
        sources = cmds.listConnections(engine + ".surfaceShader") or []
        if not sources:
            continue
        out.append({"material": sources[0], "type": cmds.nodeType(sources[0]),
                    "shading_group": engine, "assigned_to": _assigned(engine)[:50]})
    return {"materials": out}


def material_info(material):
    node = _resolve(material)
    values, textures = {}, {}
    for key, names in PROPERTIES.items():
        for name in names:
            if cmds.attributeQuery(name, node=node, exists=True):
                values[key] = get_value(node, name)
                source = cmds.listConnections("%s.%s" % (node, name), source=True, destination=False)
                if source:
                    textures[key] = source[0]
                break
    return {"material": node, "type": cmds.nodeType(node), "values": values, "connected": textures}


def list_aovs():
    out = []
    for node in cmds.ls(type="aiAOV") or []:
        out.append({"node": node, "name": cmds.getAttr(node + ".name"), "enabled": cmds.getAttr(node + ".enabled")})
    return {"aovs": out}


def render_info():
    """Everything that decides what a render will look like."""
    width = cmds.getAttr("defaultResolution.width")
    out = {
        "renderer": cmds.getAttr("defaultRenderGlobals.currentRenderer"),
        "available_renderers": cmds.renderer(query=True, namesOfAvailableRenderers=True),
        "resolution": [width, cmds.getAttr("defaultResolution.height")],
        "frame_range": [cmds.getAttr("defaultRenderGlobals.startFrame"),
                        cmds.getAttr("defaultRenderGlobals.endFrame")],
        "animation_enabled": cmds.getAttr("defaultRenderGlobals.animation"),
        "file_prefix": cmds.getAttr("defaultRenderGlobals.imageFilePrefix"),
        "images_dir": cmds.workspace(query=True, rootDirectory=True) + (cmds.workspace(fileRuleEntry="images") or "images"),
        "renderable_cameras": [c["name"] for c in list_cameras()["cameras"] if c["renderable"]],
        "lights": len(_all_lights()),
        "color_management": cmds.colorManagementPrefs(query=True, cmEnabled=True),
        "render_space": cmds.colorManagementPrefs(query=True, renderingSpaceName=True),
        "view_transform": cmds.colorManagementPrefs(query=True, viewTransformName=True),
    }
    if cmds.objExists("defaultArnoldRenderOptions"):
        out["arnold"] = {key: cmds.getAttr("defaultArnoldRenderOptions." + attr) for key, attr in SAMPLING.items()
                         if cmds.attributeQuery(attr, node="defaultArnoldRenderOptions", exists=True)}
        out["arnold"]["device"] = "GPU" if cmds.getAttr("defaultArnoldRenderOptions.renderDevice") else "CPU"
        out["image_format"] = cmds.getAttr("defaultArnoldDriver.aiTranslator")
        out["aovs"] = [a["name"] for a in list_aovs()["aovs"]]
    return out


def check_render():
    """Problems that would spoil a render."""
    problems = []
    if not any(c["renderable"] for c in list_cameras()["cameras"]):
        problems.append("No renderable camera.")
    if not _all_lights():
        problems.append("No light: the render will be black unless materials emit.")
    for node in cmds.ls(type="file") or []:
        path = cmds.getAttr(node + ".fileTextureName")
        if not path or ("<" not in path and not os.path.isfile(cmds.workspace(expandName=path))):
            problems.append("Missing texture on %s: %s" % (node, path or "(empty)"))
    for node in cmds.ls(type="aiSkyDomeLight") or []:
        for source in cmds.listConnections(node + ".color", type="file") or []:
            if not os.path.isfile(cmds.getAttr(source + ".fileTextureName")):
                problems.append("Missing HDRI on %s" % node)
    bare = [m for m in cmds.ls(type="mesh", noIntermediate=True, long=True) or []
            if not cmds.listConnections(m, type="shadingEngine")]
    if bare:
        problems.append("%d mesh(es) without material: %s" % (len(bare), ", ".join(_short(m) for m in bare[:5])))
    if not cmds.file(query=True, sceneName=True):
        problems.append("Scene never saved: relative texture paths may not resolve.")
    return {"ok": not problems, "problems": problems}


# --------------------------------------------------------------------------- settings
@undoable
def set_render_settings(renderer=None, width=None, height=None, start=None, end=None, step=None,
                        image_format=None, file_prefix=None):
    if renderer:
        if renderer == "arnold":
            _arnold()
        if renderer not in cmds.renderer(query=True, namesOfAvailableRenderers=True):
            raise OpError("Unknown renderer %s" % renderer)
        cmds.setAttr("defaultRenderGlobals.currentRenderer", renderer, type="string")
    if width:
        cmds.setAttr("defaultResolution.width", int(width))
    if height:
        cmds.setAttr("defaultResolution.height", int(height))
    if width or height:
        cmds.setAttr("defaultResolution.deviceAspectRatio",
                     cmds.getAttr("defaultResolution.width") / float(cmds.getAttr("defaultResolution.height")))
    if start is not None or end is not None:
        cmds.setAttr("defaultRenderGlobals.animation", 1)
        cmds.setAttr("defaultRenderGlobals.putFrameBeforeExt", 1)
        cmds.setAttr("defaultRenderGlobals.outFormatControl", 0)
        cmds.setAttr("defaultRenderGlobals.periodInExt", 1)
        cmds.setAttr("defaultRenderGlobals.extensionPadding", 4)
    if start is not None:
        cmds.setAttr("defaultRenderGlobals.startFrame", start)
    if end is not None:
        cmds.setAttr("defaultRenderGlobals.endFrame", end)
    if step:
        cmds.setAttr("defaultRenderGlobals.byFrameStep", step)
    if image_format:
        if image_format not in FORMATS:
            raise OpError("image_format must be one of %s" % ", ".join(FORMATS))
        if cmds.objExists("defaultArnoldDriver"):
            cmds.setAttr("defaultArnoldDriver.aiTranslator", image_format, type="string")
        cmds.setAttr("defaultRenderGlobals.imageFormat", FORMATS[image_format])
    if file_prefix is not None:
        cmds.setAttr("defaultRenderGlobals.imageFilePrefix", file_prefix, type="string")
    return render_info()


@undoable
def set_arnold_settings(settings=None, device=None):
    """Sampling and ray depth, by friendly name."""
    _arnold()
    for key, value in (settings or {}).items():
        if key not in SAMPLING:
            raise OpError("Unknown setting %s. Known: %s" % (key, ", ".join(SAMPLING)))
        set_value("defaultArnoldRenderOptions", SAMPLING[key], value)
    if device:
        cmds.setAttr("defaultArnoldRenderOptions.renderDevice", 1 if device.upper() == "GPU" else 0)
    return render_info()["arnold"]


@undoable
def set_denoiser(enabled=True, kind="oidn"):
    _arnold()
    node_type = {"oidn": "aiImagerDenoiserOidn", "optix": "aiImagerDenoiserOptix"}.get(kind)
    if not node_type:
        raise OpError("kind must be oidn or optix")
    existing = cmds.ls(type=("aiImagerDenoiserOidn", "aiImagerDenoiserOptix")) or []
    if existing:
        cmds.delete(existing)
    if enabled:
        node = cmds.createNode(node_type, skipSelect=True)
        cmds.connectAttr(node + ".message", "defaultArnoldRenderOptions.imagers", nextAvailable=True)
        return {"denoiser": node}
    return {"denoiser": None}


@undoable
def set_color_management(enabled=None, view_transform=None, render_space=None):
    if enabled is not None:
        cmds.colorManagementPrefs(edit=True, cmEnabled=enabled)
    if render_space:
        cmds.colorManagementPrefs(edit=True, renderingSpaceName=render_space)
    if view_transform:
        cmds.colorManagementPrefs(edit=True, viewTransformName=view_transform)
    return {"enabled": cmds.colorManagementPrefs(query=True, cmEnabled=True),
            "render_space": cmds.colorManagementPrefs(query=True, renderingSpaceName=True),
            "view_transform": cmds.colorManagementPrefs(query=True, viewTransformName=True),
            "views": cmds.colorManagementPrefs(query=True, viewTransformNames=True)}


@undoable
def add_aov(name):
    _arnold()
    import mtoa.aovs

    if any(a["name"] == name for a in list_aovs()["aovs"]):
        raise OpError("AOV %s already exists" % name)
    mtoa.aovs.AOVInterface().addAOV(name)
    return list_aovs()


@undoable
def remove_aov(name):
    for aov in list_aovs()["aovs"]:
        if aov["name"] == name:
            cmds.delete(aov["node"])
            return list_aovs()
    raise OpError("No AOV named %s" % name)


# --------------------------------------------------------------------------- cameras
def _aim(node, target):
    """Point the node's -Z axis (cameras, lights) at a position."""
    locator = cmds.spaceLocator()[0]
    cmds.xform(locator, worldSpace=True, translation=target)
    constraint = cmds.aimConstraint(locator, node, aimVector=(0, 0, -1), upVector=(0, 1, 0),
                                    worldUpType="vector", worldUpVector=(0, 1, 0))
    cmds.delete(constraint)
    cmds.delete(locator)


def _bounds(nodes=None):
    targets = [_resolve(n) for n in nodes] if nodes else (cmds.ls(type="mesh", noIntermediate=True, long=True) or [])
    if not targets:
        return [0.0, 0.0, 0.0], 10.0
    box = cmds.exactWorldBoundingBox(targets)
    center = [(box[i] + box[i + 3]) / 2.0 for i in range(3)]
    radius = max(sum((box[i + 3] - box[i]) ** 2 for i in range(3)) ** 0.5 / 2.0, 0.001)
    return center, radius


@undoable
def create_camera(name=None, translate=None, look_at=None, focal_length=35.0, renderable=True):
    node, shape = cmds.camera(focalLength=focal_length)
    if name:
        node = cmds.rename(node, name)
        shape = cmds.listRelatives(node, shapes=True, fullPath=True)[0]
    if translate is not None:
        cmds.xform(node, worldSpace=True, translation=translate)
    if look_at is not None:
        _aim(node, look_at)
    if renderable:
        for other in cmds.ls(type="camera") or []:
            cmds.setAttr(other + ".renderable", 0)
        cmds.setAttr(shape + ".renderable", 1)
    return {"camera": _resolve(node)}


@undoable
def set_camera(camera, focal_length=None, renderable=None, depth_of_field=None, focus_distance=None,
               f_stop=None, look_at=None, translate=None):
    shape = _camera_shape(camera)
    node = _transform_of(shape)
    if translate is not None:
        cmds.xform(node, worldSpace=True, translation=translate)
    if look_at is not None:
        _aim(node, look_at)
    if focal_length:
        cmds.setAttr(shape + ".focalLength", focal_length)
    if renderable is not None:
        cmds.setAttr(shape + ".renderable", renderable)
    if depth_of_field is not None:
        cmds.setAttr(shape + ".depthOfField", depth_of_field)
        if cmds.attributeQuery("aiEnableDOF", node=shape, exists=True):
            cmds.setAttr(shape + ".aiEnableDOF", depth_of_field)
    if focus_distance:
        cmds.setAttr(shape + ".focusDistance", focus_distance)
        if cmds.attributeQuery("aiFocusDistance", node=shape, exists=True):
            cmds.setAttr(shape + ".aiFocusDistance", focus_distance)
    if f_stop:
        cmds.setAttr(shape + ".fStop", f_stop)
        if cmds.attributeQuery("aiApertureSize", node=shape, exists=True):
            unit = 0.1  # aperture radius in scene units (cm) from focal length in mm
            cmds.setAttr(shape + ".aiApertureSize", cmds.getAttr(shape + ".focalLength") * unit / (2.0 * f_stop))
    return list_cameras()


@undoable
def frame_camera(camera, nodes=None, azimuth=35.0, elevation=20.0, margin=1.15):
    """Move a camera so the objects (default: all meshes) fill the picture."""
    import math

    shape = _camera_shape(camera)
    node = _transform_of(shape)
    center, radius = _bounds(nodes)
    aperture = cmds.getAttr(shape + ".horizontalFilmAperture") * 25.4
    aspect = cmds.getAttr("defaultResolution.width") / float(cmds.getAttr("defaultResolution.height"))
    half = math.atan(aperture / (2.0 * cmds.getAttr(shape + ".focalLength")))
    half = min(half, math.atan(math.tan(half) / aspect))
    distance = radius * margin / math.sin(half)
    a, e = math.radians(azimuth), math.radians(elevation)
    position = [center[0] + distance * math.cos(e) * math.sin(a), center[1] + distance * math.sin(e),
                center[2] + distance * math.cos(e) * math.cos(a)]
    cmds.xform(node, worldSpace=True, translation=position)
    _aim(node, center)
    cmds.setAttr(shape + ".farClipPlane", max(cmds.getAttr(shape + ".farClipPlane"), distance + radius * 4))
    return {"camera": node, "distance": distance, "target": center}


@undoable
def create_turntable(frames=120, camera_name="turntableCam", nodes=None, elevation=15.0, focal_length=50.0):
    """A camera orbiting the objects once over `frames`, and the render range to match."""
    center, _ = _bounds(nodes)
    camera = create_camera(name=camera_name, focal_length=focal_length)["camera"]
    frame_camera(camera, nodes=nodes, azimuth=0.0, elevation=elevation)
    rig = cmds.group(empty=True, name=camera_name + "_rig", world=True)
    cmds.xform(rig, worldSpace=True, translation=center)
    camera = cmds.parent(camera, rig)[0]
    cmds.setKeyframe(rig, attribute="rotateY", time=1, value=0, inTangentType="linear", outTangentType="linear")
    cmds.setKeyframe(rig, attribute="rotateY", time=frames + 1, value=360, inTangentType="linear", outTangentType="linear")
    cmds.playbackOptions(minTime=1, maxTime=frames, animationStartTime=1, animationEndTime=frames)
    set_render_settings(start=1, end=frames)
    return {"camera": _resolve(camera), "rig": _resolve(rig), "frames": frames}


# --------------------------------------------------------------------------- lights
def _light_values(shape, color=None, intensity=None, exposure=None, samples=None, attributes=None):
    values = dict(attributes or {})
    if color is not None:
        values["color"] = color
    if intensity is not None:
        values["intensity"] = intensity
    if exposure is not None:
        name = "exposure" if cmds.attributeQuery("exposure", node=shape, exists=True) else "aiExposure"
        values[name] = exposure
    if samples is not None:
        name = "aiSamples"
        values[name] = samples
    for key, value in values.items():
        set_value(shape, key, value)


@undoable
def create_light(type, name=None, translate=None, rotate=None, look_at=None, scale=None,
                 color=None, intensity=None, exposure=None, samples=None, attributes=None):
    if type not in LIGHTS:
        raise OpError("type must be one of %s" % ", ".join(LIGHTS))
    if type.startswith("ai_"):
        _arnold()
    node_type = LIGHTS[type]
    shape = cmds.shadingNode(node_type, asLight=True)
    if cmds.nodeType(shape) == "transform":
        node = shape
        shape = cmds.listRelatives(node, shapes=True, fullPath=True)[0]
    else:
        node = cmds.listRelatives(shape, parent=True, fullPath=True)[0]
    if name:
        node = cmds.rename(node, name)
    node = _resolve(node)
    shape = cmds.listRelatives(node, shapes=True, fullPath=True)[0]
    if translate is not None:
        cmds.xform(node, worldSpace=True, translation=translate)
    if rotate is not None:
        cmds.xform(node, worldSpace=True, rotation=rotate)
    if look_at is not None:
        _aim(node, look_at)
    if scale is not None:
        cmds.xform(node, scale=scale)
    _light_values(shape, color, intensity, exposure, samples, attributes)
    return {"light": node, "shape": shape}


@undoable
def set_light(light, color=None, intensity=None, exposure=None, samples=None, look_at=None, attributes=None):
    node = _resolve(light)
    shape = node if node in _all_lights() else (cmds.listRelatives(node, shapes=True, fullPath=True) or [None])[0]
    if shape not in _all_lights():
        raise OpError("Not a light: %s" % node)
    if look_at is not None:
        _aim(_transform_of(shape), look_at)
    _light_values(shape, color, intensity, exposure, samples, attributes)
    return list_lights()


@undoable
def three_point_lighting(nodes=None, intensity=1.0, key_azimuth=45.0):
    """Key, fill and rim area lights around the objects, sized to them."""
    import math

    _arnold()
    center, radius = _bounds(nodes)
    made = []
    distance = radius * 3.0
    for name, azimuth, elevation, stops, color in (
        ("keyLight", key_azimuth, 40.0, 0.0, (1.0, 0.96, 0.9)),
        ("fillLight", key_azimuth - 90.0, 15.0, -1.5, (0.85, 0.9, 1.0)),
        ("rimLight", key_azimuth + 150.0, 45.0, -0.3, (1.0, 1.0, 1.0)),
    ):
        a, e = math.radians(azimuth), math.radians(elevation)
        position = [center[0] + distance * math.cos(e) * math.sin(a), center[1] + distance * math.sin(e),
                    center[2] + distance * math.cos(e) * math.cos(a)]
        # A normalized area light falls off with distance squared.
        power = math.log(max(distance * distance * 1.5 * intensity, 1e-6), 2.0) + stops
        made.append(create_light("ai_area", name=name, translate=position, look_at=center,
                                 scale=[radius, radius, radius], color=list(color), intensity=1.0,
                                 exposure=power)["light"])
    return {"lights": made}


@undoable
def set_environment(hdri=None, color=None, intensity=None, exposure=None, rotation=None, camera_visible=None):
    """Arnold sky dome: an HDRI file or a plain color."""
    _arnold()
    domes = cmds.ls(type="aiSkyDomeLight", long=True) or []
    if domes:
        shape = domes[0]
    else:
        shape = create_light("ai_skydome", name="environmentDome")["shape"]
    node = _transform_of(shape)
    if hdri:
        if not os.path.isfile(hdri):
            raise OpError("HDRI not found: %s" % hdri)
        texture = _file_node(hdri, color_space="Raw")
        cmds.connectAttr(texture + ".outColor", shape + ".color", force=True)
    elif color is not None:
        for source in cmds.listConnections(shape + ".color", source=True, destination=False, plugs=True) or []:
            cmds.disconnectAttr(source, shape + ".color")
        set_value(shape, "color", color)
    _light_values(shape, None, intensity, exposure)
    if rotation is not None:
        cmds.setAttr(node + ".rotateY", rotation)
    if camera_visible is not None:
        cmds.setAttr(shape + ".camera", 1 if camera_visible else 0)
    return {"dome": node}


@undoable
def create_backdrop(nodes=None, color=None, size=8.0):
    """A seamless studio floor curving into a wall, behind the objects."""
    center, radius = _bounds(nodes)
    targets = [_resolve(n) for n in nodes] if nodes else (cmds.ls(type="mesh", noIntermediate=True, long=True) or [])
    floor = cmds.exactWorldBoundingBox(targets)[1] if targets else 0.0
    width = radius * size
    plane = cmds.polyPlane(width=width, height=width, subdivisionsX=1, subdivisionsY=20, name="backdrop")[0]
    for i in range(cmds.polyEvaluate(plane, vertex=True)):
        x, _, z = cmds.pointPosition("%s.vtx[%d]" % (plane, i), local=True)
        depth = (width / 2.0 - z) / width  # 0 front, 1 back
        rise = max(0.0, depth - 0.65) / 0.35
        cmds.xform("%s.vtx[%d]" % (plane, i), objectSpace=True, translation=(x, rise ** 2 * width * 0.45, z))
    cmds.xform(plane, worldSpace=True, translation=(center[0], floor, center[2]))
    cmds.polySoftEdge(plane, angle=180)
    create_material("aiStandardSurface" if "aiStandardSurface" in cmds.allNodeTypes() else "standardSurface",
                    name="backdrop_mat", values={"color": color or [0.5, 0.5, 0.5], "roughness": 0.8},
                    assign_to=[plane])
    return {"node": _resolve(plane)}


# --------------------------------------------------------------------------- materials
def _apply_values(node, values):
    for key, value in (values or {}).items():
        names = PROPERTIES.get(key, (key,))
        for name in names:
            if cmds.attributeQuery(name, node=node, exists=True):
                set_value(node, name, value)
                break
        else:
            raise OpError("%s has no property %s" % (node, key))


def _engine(material):
    engines = cmds.listConnections(material, type="shadingEngine") or []
    if engines:
        return engines[0]
    engine = cmds.sets(renderable=True, noSurfaceShader=True, empty=True, name=material + "SG")
    cmds.connectAttr(material + ".outColor", engine + ".surfaceShader", force=True)
    return engine


@undoable
def create_material(type="standardSurface", name=None, values=None, assign_to=None):
    """values: color, metalness, roughness, specular, transmission, ior, emission, emission_color,
    opacity, subsurface, coat, or any attribute name."""
    if type not in MATERIALS:
        raise OpError("type must be one of %s" % ", ".join(MATERIALS))
    if type.startswith("ai"):
        _arnold()
    kwargs = {"asShader": True}
    if name:
        kwargs["name"] = name
    node = cmds.shadingNode(type, **kwargs)
    _apply_values(node, values)
    engine = _engine(node)
    if assign_to:
        cmds.sets([_resolve(n) if "[" not in n else n for n in assign_to], edit=True, forceElement=engine)
    return {"material": node, "shading_group": engine}


@undoable
def set_material(material, values):
    node = _resolve(material)
    _apply_values(node, values)
    return material_info(node)


@undoable
def assign_material(material, nodes):
    """nodes: objects, or faces such as pCube1.f[0:3]."""
    node = _resolve(material)
    targets = [_resolve(n) if "[" not in n else n for n in nodes]
    cmds.sets(targets, edit=True, forceElement=_engine(node))
    return {"material": node, "assigned": targets}


def _file_node(path, color_space=None):
    texture = cmds.shadingNode("file", asTexture=True, isColorManaged=True)
    place = cmds.shadingNode("place2dTexture", asUtility=True)
    for a in ("coverage", "translateFrame", "rotateFrame", "mirrorU", "mirrorV", "stagger", "wrapU", "wrapV",
              "repeatUV", "offset", "rotateUV", "noiseUV", "vertexUvOne", "vertexUvTwo", "vertexUvThree",
              "vertexCameraOne"):
        cmds.connectAttr("%s.%s" % (place, a), "%s.%s" % (texture, a), force=True)
    cmds.connectAttr(place + ".outUV", texture + ".uv")
    cmds.connectAttr(place + ".outUvFilterSize", texture + ".uvFilterSize")
    cmds.setAttr(texture + ".fileTextureName", path.replace("\\", "/"), type="string")
    if color_space:
        cmds.setAttr(texture + ".ignoreColorSpaceFileRules", 1)
        cmds.setAttr(texture + ".colorSpace", color_space, type="string")
    return texture


@undoable
def connect_texture(material, property, path, repeat=None):
    """property: color, roughness, metalness, emission_color, opacity, normal..."""
    node = _resolve(material)
    if not os.path.isfile(path):
        raise OpError("Texture not found: %s" % path)
    data = property in ("roughness", "metalness", "normal", "specular", "transmission")
    texture = _file_node(path, color_space="Raw" if data else None)
    if repeat:
        place = cmds.listConnections(texture, type="place2dTexture")[0]
        cmds.setAttr(place + ".repeatUV", repeat[0], repeat[1], type="float2")
    if property == "normal":
        attribute = "normalCamera"
        if cmds.nodeType(node).startswith("ai"):
            _arnold()
            normal = cmds.shadingNode("aiNormalMap", asUtility=True)
            cmds.connectAttr(texture + ".outColor", normal + ".input")
            cmds.connectAttr(normal + ".outValue", node + "." + attribute, force=True)
        else:
            bump = cmds.shadingNode("bump2d", asUtility=True)
            cmds.setAttr(bump + ".bumpInterp", 1)
            cmds.connectAttr(texture + ".outAlpha", bump + ".bumpValue")
            cmds.connectAttr(bump + ".outNormal", node + "." + attribute, force=True)
    else:
        for name in PROPERTIES.get(property, (property,)):
            if cmds.attributeQuery(name, node=node, exists=True):
                children = cmds.attributeQuery(name, node=node, numberOfChildren=True)
                if data:
                    cmds.setAttr(texture + ".alphaIsLuminance", 1)
                source = "outColor" if children and children[0] == 3 else "outAlpha"
                cmds.connectAttr("%s.%s" % (texture, source), "%s.%s" % (node, name), force=True)
                break
        else:
            raise OpError("%s has no property %s" % (node, property))
    return {"material": node, "property": property, "texture": texture}


# --------------------------------------------------------------------------- output
def playblast(directory, start=None, end=None, width=1280, height=720, camera=None, overwrite=False):
    """Viewport preview of the animation as numbered PNG files."""
    _require_gui()
    if not os.path.isabs(directory):
        raise OpError("directory must be absolute")
    if os.path.isdir(directory) and os.listdir(directory) and not overwrite:
        raise OpError("%s is not empty. Pass overwrite=true only if the user agreed." % directory)
    os.makedirs(directory, exist_ok=True)
    panel = cmds.getPanel(withFocus=True)
    if cmds.getPanel(typeOf=panel) != "modelPanel":
        panel = cmds.getPanel(type="modelPanel")[0]
    previous = cmds.modelPanel(panel, query=True, camera=True)
    try:
        if camera:
            cmds.lookThru(panel, _resolve(camera))
        cmds.playblast(filename=directory.replace("\\", "/") + "/playblast", format="image", compression="png",
                       startTime=cmds.playbackOptions(query=True, minTime=True) if start is None else start,
                       endTime=cmds.playbackOptions(query=True, maxTime=True) if end is None else end,
                       widthHeight=(width, height), percent=100, viewer=False, offScreen=True,
                       forceOverwrite=True, showOrnaments=False)
    finally:
        cmds.lookThru(panel, previous)
    return {"directory": directory, "files": len(os.listdir(directory))}


def _render_program():
    folder = os.path.join(os.environ.get("MAYA_LOCATION", ""), "bin")
    path = os.path.join(folder, "Render.exe" if sys.platform == "win32" else "Render")
    if not os.path.isfile(path):
        raise OpError("Maya's Render program was not found in %s" % folder)
    return path


def render_start(camera=None, start=None, end=None, width=None, height=None, output_dir=None,
                 renderer=None, image_format=None, samples=None, overwrite=False):
    """Render a copy of the scene in another process: the open Maya stays usable."""
    renderer = renderer or cmds.getAttr("defaultRenderGlobals.currentRenderer")
    if renderer == "arnold":
        _arnold()
    job_id = jobs.new_id()
    if output_dir:
        if not os.path.isabs(output_dir):
            raise OpError("output_dir must be absolute")
        if os.path.isdir(output_dir) and os.listdir(output_dir) and not overwrite:
            raise OpError("%s is not empty. Pass overwrite=true only if the user agreed." % output_dir)
    else:
        output_dir = os.path.join(jobs.work_dir(job_id), "images")
    os.makedirs(output_dir, exist_ok=True)
    scene = os.path.join(jobs.work_dir(job_id), "scene.mb").replace("\\", "/")
    modified = cmds.file(query=True, modified=True)
    # Without an Arnold license, a batch render stops unless told to carry on
    # with a watermark. Only the exported copy gets that setting.
    cmds.undoInfo(stateWithoutFlush=False)
    try:
        abort = None
        if renderer == "arnold":
            abort = cmds.getAttr("defaultArnoldRenderOptions.abortOnLicenseFail")
            cmds.setAttr("defaultArnoldRenderOptions.abortOnLicenseFail", False)
        try:
            cmds.file(scene, exportAll=True, force=True, type="mayaBinary", preserveReferences=True)
        finally:
            if abort is not None:
                cmds.setAttr("defaultArnoldRenderOptions.abortOnLicenseFail", abort)
            cmds.file(modified=modified)
    finally:
        cmds.undoInfo(stateWithoutFlush=True)
    first = cmds.currentTime(query=True) if start is None else start
    last = first if end is None else end
    command = [_render_program(), "-r", renderer, "-s", str(first), "-e", str(last), "-b", "1",
               "-rd", output_dir.replace("\\", "/"), "-im", "render", "-fnc", "name.#.ext", "-pad", "4",
               "-proj", cmds.workspace(query=True, rootDirectory=True)]
    if camera:
        command += ["-cam", _transform_of(_camera_shape(camera))]
    if width:
        command += ["-x", str(int(width))]
    if height:
        command += ["-y", str(int(height))]
    if image_format:
        command += ["-of", image_format]
    if samples and renderer == "arnold":
        command += ["-ai:as", str(int(samples))]
    command.append(scene)
    expected = int(last - first) + 1
    return jobs.start(job_id, command, output_dir, "render %s-%s" % (first, last), expected)


def render_preview_start(camera=None, width=640, samples=2, frame=None):
    """One small frame, to look at the result (returned by render_job)."""
    aspect = cmds.getAttr("defaultResolution.height") / float(cmds.getAttr("defaultResolution.width"))
    if camera is None:
        renderable = [c["shape"] for c in list_cameras()["cameras"] if c["renderable"]]
        camera = renderable[0] if renderable else None
    return render_start(camera=camera, start=frame, width=width, height=int(width * aspect),
                        image_format="png", samples=samples)


def render_job(job_id):
    """Progress of a background render; a finished PNG frame comes back as a picture."""
    out = jobs.status(job_id)
    pictures = [f for f in out["last_files"] if f.lower().endswith(".png")]
    if out["state"] == "done" and pictures:
        import shutil

        copy = _temp_png()
        shutil.copyfile(pictures[-1], copy)
        out["_image"] = copy
    return out


def render_jobs():
    return jobs.listing()


def render_cancel(job_id):
    return jobs.cancel(job_id)


READS = (list_cameras, list_lights, list_materials, material_info, list_aovs, render_info, check_render,
         render_job, render_jobs, render_cancel)
_WRITES = (set_render_settings, set_arnold_settings, set_denoiser, set_color_management, add_aov, remove_aov,
           create_camera, set_camera, frame_camera, create_turntable, create_light, set_light,
           three_point_lighting, set_environment, create_backdrop, create_material, set_material,
           assign_material, connect_texture, playblast, render_start, render_preview_start)
METHODS = {f.__name__: f for f in READS + _WRITES}
WRITES = {f.__name__ for f in _WRITES}
