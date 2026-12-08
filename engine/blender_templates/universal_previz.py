#!/usr/bin/env python3
"""
VideoGenEngine — Universal 3D Base Reference Engine (Headless Blender 4.x)
Reads a declarative JSON job spec after `--` and renders deterministic 3D clay / lit /
wireframe previz PNG sequences, plus optional start/end keyframes and depth pass frames.
"""

import json
import math
import os
import shutil
import sys

import bpy
from mathutils import Vector


def parse_job_path():
    argv = sys.argv
    if "--" not in argv:
        raise RuntimeError("Missing '-- <job.json>' argument for universal_previz.py")
    idx = argv.index("--") + 1
    if idx >= len(argv):
        raise RuntimeError("Missing job.json path after '--'")
    return argv[idx]


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    if scene.world is None:
        world = bpy.data.worlds.new("PrevizWorld")
        scene.world = world
    return scene


def to_vec3(val, default=(0.0, 0.0, 0.0)):
    if isinstance(val, (list, tuple)) and len(val) >= 3:
        return (float(val[0]), float(val[1]), float(val[2]))
    return tuple(float(v) for v in default)


def to_scale3(val, default=(1.0, 1.0, 1.0)):
    if isinstance(val, (int, float)):
        s = float(val)
        return (s, s, s)
    if isinstance(val, (list, tuple)) and len(val) >= 3:
        return (float(val[0]), float(val[1]), float(val[2]))
    return tuple(float(v) for v in default)


def to_rot_rad(val, default=(0.0, 0.0, 0.0)):
    deg = to_vec3(val, default)
    return tuple(math.radians(a) for a in deg)


def set_fcurve_interpolation(obj, easing="ease_in_out"):
    if not obj or not obj.animation_data or not obj.animation_data.action:
        return
    interp = "LINEAR" if str(easing).lower() == "linear" else "BEZIER"
    action = obj.animation_data.action
    fcurves = getattr(action, "fcurves", None)
    if fcurves is None and hasattr(action, "layers"):
        # Blender 4.4+ slotted actions support
        for layer in action.layers:
            for strip in getattr(layer, "strips", []):
                for bag in getattr(strip, "channelbags", []):
                    for fc in getattr(bag, "fcurves", []):
                        for kp in fc.keyframe_points:
                            kp.interpolation = interp
        return
    for fc in (fcurves or []):
        for kp in fc.keyframe_points:
            kp.interpolation = interp


def make_matte_material(name, rgba=(0.72, 0.70, 0.67, 1.0), roughness=0.72):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.diffuse_color = rgba
    nodes = mat.node_tree.nodes
    bsdf = nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = rgba
        if "Roughness" in bsdf.inputs:
            bsdf.inputs["Roughness"].default_value = roughness
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = 0.25
    return mat


def apply_material_to_hierarchy(root_obj, mat):
    targets = [root_obj] + list(root_obj.children_recursive)
    for obj in targets:
        if obj.type == "MESH":
            obj.data.materials.clear()
            obj.data.materials.append(mat)


def add_wireframe_overlay(root_obj, wire_mat, thickness=0.014):
    targets = [root_obj] + list(root_obj.children_recursive)
    for obj in targets:
        if obj.type == "MESH":
            if len(obj.data.materials) == 0:
                obj.data.materials.append(make_matte_material("WireBase", (0.16, 0.17, 0.19, 1.0), 0.85))
            if wire_mat not in list(obj.data.materials):
                obj.data.materials.append(wire_mat)
            wire_idx = list(obj.data.materials).index(wire_mat)
            mod = obj.modifiers.new(name="PrevizWireframe", type="WIREFRAME")
            mod.thickness = thickness
            mod.use_replace = False
            mod.material_offset = wire_idx


def create_humanoid_mannequin(name="HumanoidMannequin"):
    """Procedural articulated humanoid blocking figure built from primitives."""
    root = bpy.data.objects.new(name, None)
    bpy.context.collection.objects.link(root)

    parts = [
        # (part_name, prim_type, loc, scale)
        ("pelvis", "cube", (0.0, 0.0, 0.92), (0.16, 0.11, 0.09)),
        ("torso", "cube", (0.0, 0.0, 1.22), (0.19, 0.12, 0.22)),
        ("neck", "cylinder", (0.0, 0.0, 1.49), (0.055, 0.055, 0.06)),
        ("head", "sphere", (0.0, 0.0, 1.64), (0.11, 0.125, 0.13)),
        ("shoulder_l", "sphere", (-0.24, 0.0, 1.38), (0.065, 0.065, 0.065)),
        ("shoulder_r", "sphere", (0.24, 0.0, 1.38), (0.065, 0.065, 0.065)),
        ("upper_arm_l", "cylinder", (-0.27, 0.0, 1.20), (0.048, 0.048, 0.15)),
        ("upper_arm_r", "cylinder", (0.27, 0.0, 1.20), (0.048, 0.048, 0.15)),
        ("forearm_l", "cylinder", (-0.29, 0.03, 0.93), (0.04, 0.04, 0.14)),
        ("forearm_r", "cylinder", (0.29, 0.03, 0.93), (0.04, 0.04, 0.14)),
        ("thigh_l", "cylinder", (-0.10, 0.0, 0.65), (0.068, 0.068, 0.21)),
        ("thigh_r", "cylinder", (0.10, 0.0, 0.65), (0.068, 0.068, 0.21)),
        ("shin_l", "cylinder", (-0.10, 0.0, 0.24), (0.052, 0.052, 0.20)),
        ("shin_r", "cylinder", (0.10, 0.0, 0.24), (0.052, 0.052, 0.20)),
        ("foot_l", "cube", (-0.10, 0.05, 0.035), (0.055, 0.11, 0.035)),
        ("foot_r", "cube", (0.10, 0.05, 0.035), (0.055, 0.11, 0.035)),
    ]

    for p_name, prim, loc, scl in parts:
        if prim == "cube":
            bpy.ops.mesh.primitive_cube_add(size=2.0, location=loc)
        elif prim == "sphere":
            bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=12, radius=1.0, location=loc)
        elif prim == "cylinder":
            bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=1.0, depth=2.0, location=loc)
        obj = bpy.context.active_object
        obj.name = f"{name}_{p_name}"
        obj.scale = scl
        obj.parent = root

    return root


def spawn_primitive(prim_type, name="Primitive"):
    p = str(prim_type).strip().lower()
    if p in ("humanoid_mannequin", "mannequin", "humanoid"):
        return create_humanoid_mannequin(name)

    root = bpy.data.objects.new(name, None)
    bpy.context.collection.objects.link(root)

    if p in ("cube", "box"):
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.0))
    elif p in ("sphere", "uv_sphere"):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=16, radius=0.5, location=(0.0, 0.0, 0.0))
    elif p == "cylinder":
        bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.5, depth=1.0, location=(0.0, 0.0, 0.0))
    elif p == "cone":
        bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=0.5, depth=1.0, location=(0.0, 0.0, 0.0))
    elif p == "plane":
        bpy.ops.mesh.primitive_plane_add(size=2.0, location=(0.0, 0.0, 0.0))
    elif p == "torus":
        bpy.ops.mesh.primitive_torus_add(major_radius=0.6, minor_radius=0.2, location=(0.0, 0.0, 0.0))
    else:
        raise ValueError(f"Unsupported primitive type: {prim_type}")

    mesh_obj = bpy.context.active_object
    mesh_obj.name = f"{name}_mesh"
    mesh_obj.parent = root
    return root


def import_external_mesh(file_path, name="ImportedAsset"):
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"3D asset file not found: {file_path}")

    ext = os.path.splitext(file_path)[1].lower()
    before = set(bpy.data.objects)

    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=file_path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=file_path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=file_path)
    elif ext == ".stl":
        bpy.ops.wm.stl_import(filepath=file_path)
    else:
        raise ValueError(f"Unsupported 3D asset extension '{ext}': {file_path}")

    new_objs = [o for o in bpy.data.objects if o not in before]
    root = bpy.data.objects.new(name, None)
    bpy.context.collection.objects.link(root)

    top_new = [o for o in new_objs if o.parent is None or o.parent not in new_objs]
    for obj in top_new:
        obj.parent = root

    return root


def add_ground_plane(scene_cfg, style):
    if scene_cfg.get("ground", True) is False:
        return None
    ground_size = float(scene_cfg.get("ground_size", 40.0))
    bpy.ops.mesh.primitive_plane_add(size=ground_size, location=(0.0, 0.0, 0.0))
    plane = bpy.context.active_object
    plane.name = "PrevizGround"
    color = (0.28, 0.27, 0.26, 1.0) if style != "wireframe" else (0.10, 0.11, 0.13, 1.0)
    mat = make_matte_material("PrevizGroundMat", color, roughness=0.92)
    plane.data.materials.append(mat)
    return plane


def setup_studio_lights():
    lights = [
        ("KeyLight", "AREA", (5.0, -5.5, 6.5), (math.radians(52), 0.0, math.radians(42)), 520.0, 3.5, (1.0, 0.96, 0.90)),
        ("FillLight", "AREA", (-5.5, -3.5, 4.0), (math.radians(65), 0.0, math.radians(-58)), 220.0, 4.5, (0.85, 0.92, 1.0)),
        ("RimLight", "AREA", (0.0, 6.0, 4.8), (math.radians(122), 0.0, 0.0), 340.0, 3.0, (1.0, 0.98, 0.95)),
    ]
    for name, ltype, loc, rot, energy, size, color in lights:
        ldata = bpy.data.lights.new(name=name, type=ltype)
        ldata.energy = energy
        ldata.color = color
        if ltype == "AREA":
            ldata.size = size
        lobj = bpy.data.objects.new(name=name, object_data=ldata)
        lobj.location = loc
        lobj.rotation_euler = rot
        bpy.context.collection.objects.link(lobj)


def setup_camera_rig(scene, cam_cfg, frame_start, frame_end):
    cam_data = bpy.data.cameras.new(name="PrevizCamera")
    cam_data.lens = float(cam_cfg.get("lens_mm", 35.0))
    cam_data.clip_start = 0.05
    cam_data.clip_end = 500.0
    cam_obj = bpy.data.objects.new(name="PrevizCamera", object_data=cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    target_obj = bpy.data.objects.new(name="CameraTarget", object_data=None)
    bpy.context.collection.objects.link(target_obj)

    track = cam_obj.constraints.new(type="TRACK_TO")
    track.target = target_obj
    track.track_axis = "TRACK_NEGATIVE_Z"
    track.up_axis = "UP_Y"

    easing = cam_cfg.get("easing", "ease_in_out")
    keyframes = cam_cfg.get("keyframes")

    if isinstance(keyframes, list) and len(keyframes) > 0:
        default_target = to_vec3(cam_cfg.get("target"), (0.0, 0.0, 0.8))
        for kf in keyframes:
            fr = int(kf.get("frame", frame_start))
            if "pos" in kf:
                cam_obj.location = to_vec3(kf["pos"], (0.0, -6.0, 2.5))
                cam_obj.keyframe_insert(data_path="location", frame=fr)
            t_pos = to_vec3(kf.get("target"), default_target)
            target_obj.location = t_pos
            target_obj.keyframe_insert(data_path="location", frame=fr)
            if "lens_mm" in kf:
                cam_data.lens = float(kf["lens_mm"])
                cam_data.keyframe_insert(data_path="lens", frame=fr)
        set_fcurve_interpolation(cam_obj, easing)
        set_fcurve_interpolation(target_obj, easing)
        return cam_obj, target_obj

    preset = str(cam_cfg.get("preset", "orbit")).strip().lower()
    target = Vector(to_vec3(cam_cfg.get("target"), (0.0, 0.0, 0.8)))
    target_obj.location = target

    distance = float(cam_cfg.get("distance", 5.5))
    elev_deg = float(cam_cfg.get("elevation_deg", 22.0))
    elev_rad = math.radians(elev_deg)
    start_az_deg = float(cam_cfg.get("start_angle_deg", -35.0))

    def spherical_pos(az_deg, dist, el_deg):
        az = math.radians(az_deg)
        el = math.radians(el_deg)
        horiz = dist * math.cos(el)
        x = target.x + horiz * math.sin(az)
        y = target.y - horiz * math.cos(az)
        z = target.z + dist * math.sin(el)
        return Vector((x, y, z))

    if preset == "static":
        pos = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(start_az_deg, distance, elev_deg)))
        cam_obj.location = pos
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)

    elif preset == "orbit":
        angle_deg = float(cam_cfg.get("angle_deg", 90.0))
        steps = max(4, min(24, int(abs(angle_deg) / 10.0) + 2))
        for i in range(steps + 1):
            frac = i / float(steps)
            fr = int(round(frame_start + frac * (frame_end - frame_start)))
            az = start_az_deg + frac * angle_deg
            cam_obj.location = spherical_pos(az, distance, elev_deg)
            cam_obj.keyframe_insert(data_path="location", frame=fr)

    elif preset in ("dolly_in", "dolly_out"):
        d_start = float(cam_cfg.get("distance", 7.2 if preset == "dolly_in" else 3.2))
        d_end = float(cam_cfg.get("end_distance", 3.2 if preset == "dolly_in" else 7.2))
        p0 = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(start_az_deg, d_start, elev_deg)))
        p1 = Vector(to_vec3(cam_cfg.get("end_pos"), spherical_pos(start_az_deg, d_end, elev_deg)))
        cam_obj.location = p0
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = p1
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    elif preset in ("pan_left", "pan_right"):
        sign = -1.0 if preset == "pan_left" else 1.0
        span = float(cam_cfg.get("pan_span", 2.4)) * sign
        cam_obj.location = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(0.0, distance, elev_deg)))
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        t0 = target + Vector((-span * 0.5, 0.0, 0.0))
        t1 = target + Vector((span * 0.5, 0.0, 0.0))
        target_obj.location = t0
        target_obj.keyframe_insert(data_path="location", frame=frame_start)
        target_obj.location = t1
        target_obj.keyframe_insert(data_path="location", frame=frame_end)

    elif preset == "crane_up":
        el0 = float(cam_cfg.get("start_elevation_deg", 8.0))
        el1 = float(cam_cfg.get("end_elevation_deg", 52.0))
        steps = 8
        for i in range(steps + 1):
            frac = i / float(steps)
            fr = int(round(frame_start + frac * (frame_end - frame_start)))
            el = el0 + frac * (el1 - el0)
            cam_obj.location = spherical_pos(start_az_deg, distance, el)
            cam_obj.keyframe_insert(data_path="location", frame=fr)

    elif preset == "flythrough":
        p0 = Vector(to_vec3(cam_cfg.get("start_pos"), (-3.5, -6.5, 2.2)))
        p1 = Vector(to_vec3(cam_cfg.get("end_pos"), (3.5, 2.0, 1.8)))
        cam_obj.location = p0
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = p1
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)
        if "end_target" in cam_cfg:
            target_obj.location = target
            target_obj.keyframe_insert(data_path="location", frame=frame_start)
            target_obj.location = Vector(to_vec3(cam_cfg["end_target"], target))
            target_obj.keyframe_insert(data_path="location", frame=frame_end)

    elif preset == "cutaway":
        p0 = spherical_pos(38.0, distance * 1.05, 32.0)
        p1 = spherical_pos(44.0, distance * 0.90, 28.0)
        cam_obj.location = p0
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = p1
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    else:
        # Fallback to gentle orbit
        cam_obj.location = spherical_pos(start_az_deg, distance, elev_deg)
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = spherical_pos(start_az_deg + 45.0, distance, elev_deg)
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    set_fcurve_interpolation(cam_obj, easing)
    set_fcurve_interpolation(target_obj, easing)
    return cam_obj, target_obj


def configure_render_engine(scene, style, cycles_samples=12):
    norm_style = str(style or "clay").strip().lower()
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False

    try:
        scene.view_settings.view_transform = "Standard"
    except Exception:
        try:
            scene.view_settings.view_transform = "AgX"
        except Exception:
            pass

    if norm_style in ("lit", "eevee_lit", "studio"):
        # Fast headless Cycles CPU 3-point studio lighting (avoids Mesa Eevee Next stalls)
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = max(4, int(cycles_samples))
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.max_bounces = 2
        scene.cycles.diffuse_bounces = 1
        scene.cycles.glossy_bounces = 1
        scene.cycles.transmission_bounces = 0
        scene.cycles.transparent_max_bounces = 2
        scene.cycles.use_denoising = False
        if scene.world:
            scene.world.use_nodes = True
            bg = scene.world.node_tree.nodes.get("Background")
            if bg:
                bg.inputs["Color"].default_value = (0.09, 0.09, 0.10, 1.0)
                bg.inputs["Strength"].default_value = 0.65
        setup_studio_lights()
        return "CYCLES"

    # Default 'clay' and 'wireframe' use fast headless BLENDER_WORKBENCH
    scene.render.engine = "BLENDER_WORKBENCH"
    shading = scene.display.shading
    shading.light = "STUDIO"
    shading.color_type = "MATERIAL"
    shading.show_cavity = True
    try:
        shading.cavity_type = "BOTH"
        shading.cavity_ridge_factor = 1.0
        shading.cavity_valley_factor = 1.0
    except Exception:
        pass
    shading.show_shadows = True
    shading.show_object_outline = True
    if scene.world:
        scene.world.color = (0.11, 0.11, 0.12)
    return "BLENDER_WORKBENCH"


def fallback_to_cycles_clay(scene):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 8
    scene.cycles.max_bounces = 2
    scene.cycles.diffuse_bounces = 1
    scene.cycles.glossy_bounces = 0
    scene.cycles.use_denoising = False
    if scene.world:
        scene.world.use_nodes = True
        bg = scene.world.node_tree.nodes.get("Background")
        if bg:
            bg.inputs["Color"].default_value = (0.12, 0.12, 0.13, 1.0)
            bg.inputs["Strength"].default_value = 0.7
    setup_studio_lights()


def render_depth_pass(scene, cam_obj, target_obj, depth_dir):
    os.makedirs(depth_dir, exist_ok=True)
    dist = max(1.0, (cam_obj.location - target_obj.location).length)

    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    scene.cycles.max_bounces = 0
    scene.cycles.use_denoising = False

    view_layer = scene.view_layers[0]
    view_layer.use_pass_mist = True
    if scene.world:
        scene.world.mist_settings.use_mist = True
        scene.world.mist_settings.start = max(0.2, dist * 0.2)
        scene.world.mist_settings.depth = max(6.0, dist * 2.5)
        scene.world.mist_settings.falloff = "LINEAR"

    scene.use_nodes = True
    tree = scene.node_tree
    tree.nodes.clear()

    rl = tree.nodes.new("CompositorNodeRLayers")
    inv = tree.nodes.new("CompositorNodeInvert")
    comp = tree.nodes.new("CompositorNodeComposite")
    tree.links.new(rl.outputs["Mist"], inv.inputs["Color"])
    tree.links.new(inv.outputs["Color"], comp.inputs["Image"])

    scene.render.filepath = os.path.join(depth_dir, "depth_")
    bpy.ops.render.render(animation=True)


def run_job(job_path):
    with open(job_path, "r", encoding="utf-8") as f:
        job = json.load(f)

    scene = clear_scene()
    width = int(job.get("width", 1280))
    height = int(job.get("height", 720))
    fps = int(job.get("fps", 24))
    duration = float(job.get("duration_seconds", 4.0))
    style = str(job.get("style", "clay")).strip().lower()
    frames_dir = job["frames_dir"]
    os.makedirs(frames_dir, exist_ok=True)

    total_frames = max(2, int(round(duration * fps)))
    frame_start = 1
    frame_end = total_frames

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.fps = fps
    scene.frame_start = frame_start
    scene.frame_end = frame_end

    add_ground_plane(job, style)

    clay_palette = [
        (0.76, 0.73, 0.69, 1.0),
        (0.66, 0.70, 0.74, 1.0),
        (0.78, 0.69, 0.60, 1.0),
        (0.64, 0.72, 0.65, 1.0),
    ]
    wire_mat = make_matte_material("PrevizWireEdge", (0.95, 0.68, 0.22, 1.0), roughness=0.4)

    assets = job.get("assets") or []
    if len(assets) == 0:
        assets = [{"primitive": "cube", "name": "DefaultBlock", "pos": [0, 0, 0.5], "scale": 1.0}]

    for idx, asset in enumerate(assets):
        name = str(asset.get("name") or f"Asset_{idx + 1}")
        if asset.get("path"):
            root = import_external_mesh(asset["path"], name=name)
        else:
            prim = asset.get("primitive") or asset.get("type") or "cube"
            root = spawn_primitive(prim, name=name)

        root.location = to_vec3(asset.get("pos"), (0.0, 0.0, 0.0))
        root.rotation_euler = to_rot_rad(asset.get("rot"), (0.0, 0.0, 0.0))
        root.scale = to_scale3(asset.get("scale"), (1.0, 1.0, 1.0))

        # Apply clay / color material when requested or for uniform clay/wireframe look
        custom_color = asset.get("color")
        if isinstance(custom_color, (list, tuple)) and len(custom_color) >= 3:
            rgba = (
                float(custom_color[0]),
                float(custom_color[1]),
                float(custom_color[2]),
                float(custom_color[3]) if len(custom_color) >= 4 else 1.0,
            )
            apply_material_to_hierarchy(root, make_matte_material(f"{name}_Mat", rgba))
        elif style == "clay" or not asset.get("keep_materials", False):
            rgba = clay_palette[idx % len(clay_palette)] if style != "wireframe" else (0.18, 0.19, 0.21, 1.0)
            apply_material_to_hierarchy(root, make_matte_material(f"{name}_ClayMat", rgba))

        if style == "wireframe":
            add_wireframe_overlay(root, wire_mat)

        motion = asset.get("motion")
        if isinstance(motion, dict):
            easing = motion.get("easing", "ease_in_out")
            root.keyframe_insert(data_path="location", frame=frame_start)
            root.keyframe_insert(data_path="rotation_euler", frame=frame_start)
            root.keyframe_insert(data_path="scale", frame=frame_start)

            if "to_pos" in motion:
                root.location = to_vec3(motion["to_pos"], root.location)
            if "to_rot" in motion:
                root.rotation_euler = to_rot_rad(motion["to_rot"], (0.0, 0.0, 0.0))
            if "to_scale" in motion:
                root.scale = to_scale3(motion["to_scale"], root.scale)

            root.keyframe_insert(data_path="location", frame=frame_end)
            root.keyframe_insert(data_path="rotation_euler", frame=frame_end)
            root.keyframe_insert(data_path="scale", frame=frame_end)
            set_fcurve_interpolation(root, easing)

    cam_obj, target_obj = setup_camera_rig(scene, job.get("camera") or {}, frame_start, frame_end)

    cycles_samples = int(job.get("samples", 12))
    engine_used = configure_render_engine(scene, style, cycles_samples=cycles_samples)

    scene.render.filepath = os.path.join(frames_dir, "frame_")
    try:
        bpy.ops.render.render(animation=True)
    except Exception as exc:
        if engine_used == "BLENDER_WORKBENCH":
            print(f"[previz] Workbench render failed ({exc}), falling back to Cycles CPU clay...", file=sys.stderr)
            fallback_to_cycles_clay(scene)
            bpy.ops.render.render(animation=True)
        else:
            raise

    first_frame = os.path.join(frames_dir, f"frame_{frame_start:04d}.png")
    last_frame = os.path.join(frames_dir, f"frame_{frame_end:04d}.png")

    if job.get("export_keyframes"):
        start_kf = job.get("start_keyframe_path")
        end_kf = job.get("end_keyframe_path")
        if start_kf and os.path.exists(first_frame):
            os.makedirs(os.path.dirname(start_kf), exist_ok=True)
            shutil.copy2(first_frame, start_kf)
        if end_kf and os.path.exists(last_frame):
            os.makedirs(os.path.dirname(end_kf), exist_ok=True)
            shutil.copy2(last_frame, end_kf)

    if job.get("export_depth") and job.get("depth_frames_dir"):
        render_depth_pass(scene, cam_obj, target_obj, job["depth_frames_dir"])

    print(
        json.dumps(
            {
                "ok": True,
                "frames": total_frames,
                "width": width,
                "height": height,
                "fps": fps,
                "style": style,
                "engine": scene.render.engine,
            }
        )
    )


if __name__ == "__main__":
    run_job(parse_job_path())
