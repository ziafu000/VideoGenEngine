#!/usr/bin/env python3
"""
VideoGenEngine — Universal 3D Base Reference & Lookdev Engine (Headless Blender 4.x)
Reads a declarative JSON job spec after `--` and renders deterministic 3D clay / lit /
wireframe / lookdev PNG sequences (or single stills / frame slices / resumable batches),
plus optional start/end keyframes and depth pass frames.
"""

import json
import math
import os
import re
import shutil
import sys
import time

import bpy
from mathutils import Vector


PBR_PRESETS = {
    "glass": {
        "base_color": (0.96, 0.98, 1.0, 1.0),
        "metallic": 0.0,
        "roughness": 0.04,
        "transmission": 0.96,
        "ior": 1.52,
        "coat": 0.25,
        "specular": 0.5,
    },
    "brushed_metal": {
        "base_color": (0.76, 0.78, 0.81, 1.0),
        "metallic": 1.0,
        "roughness": 0.28,
        "transmission": 0.0,
        "ior": 1.5,
        "coat": 0.0,
        "specular": 0.5,
    },
    "polished_chrome": {
        "base_color": (0.90, 0.91, 0.93, 1.0),
        "metallic": 1.0,
        "roughness": 0.05,
        "transmission": 0.0,
        "ior": 1.5,
        "coat": 0.2,
        "specular": 0.5,
    },
    "anodized": {
        "base_color": (0.14, 0.16, 0.20, 1.0),
        "metallic": 0.85,
        "roughness": 0.34,
        "transmission": 0.0,
        "ior": 1.5,
        "coat": 0.15,
        "specular": 0.5,
    },
    "coated_lens": {
        "base_color": (0.06, 0.14, 0.28, 1.0),
        "metallic": 0.10,
        "roughness": 0.03,
        "transmission": 0.82,
        "ior": 1.62,
        "coat": 0.80,
        "specular": 0.70,
    },
    "matte": {
        "base_color": (0.72, 0.70, 0.68, 1.0),
        "metallic": 0.0,
        "roughness": 0.78,
        "transmission": 0.0,
        "ior": 1.45,
        "coat": 0.0,
        "specular": 0.25,
    },
}


def parse_cli_args():
    argv = sys.argv
    if "--" not in argv:
        raise RuntimeError("Missing '-- <job.json>' argument for universal_previz.py")
    tail = argv[argv.index("--") + 1 :]
    if not tail:
        raise RuntimeError("Missing job.json path after '--'")
    check_flag = False
    job_path = None
    for tok in tail:
        if tok == "--check":
            check_flag = True
        elif job_path is None:
            job_path = tok
    if not job_path:
        raise RuntimeError("Missing job.json path after '--'")
    return job_path, check_flag


def parse_job_path():
    job_path, _ = parse_cli_args()
    return job_path


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    if scene.world is None:
        world = bpy.data.worlds.new("PrevizWorld")
        scene.world = world
    return scene


def clamp(val, lo, hi, default):
    if val is None or isinstance(val, bool):
        return default
    try:
        v = float(val)
        if math.isnan(v) or math.isinf(v):
            return default
        return max(lo, min(hi, v))
    except Exception:
        return default


def srgb_channel_to_linear(c):
    c = max(0.0, min(1.0, float(c)))
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(hex_str, alpha=1.0):
    s = str(hex_str or "").strip().lstrip("#")
    if len(s) != 6:
        return (0.5, 0.5, 0.5, float(alpha))
    r = int(s[0:2], 16) / 255.0
    g = int(s[2:4], 16) / 255.0
    b = int(s[4:6], 16) / 255.0
    return (
        srgb_channel_to_linear(r),
        srgb_channel_to_linear(g),
        srgb_channel_to_linear(b),
        float(alpha),
    )


def parse_rgba(val, default=(0.72, 0.70, 0.67, 1.0)):
    if isinstance(val, str) and val.strip().startswith("#"):
        return hex_to_linear_rgba(val.strip())
    if isinstance(val, (list, tuple)) and len(val) >= 3:
        return (
            clamp(val[0], 0.0, 1.0, default[0]),
            clamp(val[1], 0.0, 1.0, default[1]),
            clamp(val[2], 0.0, 1.0, default[2]),
            clamp(val[3], 0.0, 1.0, 1.0) if len(val) >= 4 else 1.0,
        )
    return tuple(float(v) for v in default)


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


def eval_easing(u, easing="ease_in_out"):
    u = max(0.0, min(1.0, float(u)))
    name = str(easing or "ease_in_out").strip().lower()
    if name == "linear":
        return u
    if name in ("ease_in", "power2_in"):
        return u * u
    if name in ("ease_out", "power2_out"):
        return 1.0 - (1.0 - u) * (1.0 - u)
    if name in ("ease_in_out", "power2_in_out"):
        return 2.0 * u * u if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 2) / 2.0
    if name == "power3_in":
        return u * u * u
    if name == "power3_out":
        return 1.0 - (1.0 - u) ** 3
    if name == "power3_in_out":
        return 4.0 * (u ** 3) if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 3) / 2.0
    return 2.0 * u * u if u < 0.5 else 1.0 - ((-2.0 * u + 2.0) ** 2) / 2.0


def is_track(val):
    """Detect piecewise eased keyframe track arrays [[t_norm, value, easing?], ...]."""
    return (
        isinstance(val, list)
        and len(val) > 0
        and isinstance(val[0], (list, tuple))
        and len(val[0]) >= 2
        and isinstance(val[0][0], (int, float))
    )


def eval_track(track_or_val, t_norm, default_val, is_vec3=False):
    if not is_track(track_or_val):
        if is_vec3:
            return to_vec3(track_or_val, default_val)
        return float(track_or_val) if isinstance(track_or_val, (int, float)) else float(default_val)

    pts = []
    for entry in track_or_val:
        if not isinstance(entry, (list, tuple)) or len(entry) < 2:
            continue
        t_k = max(0.0, min(1.0, float(entry[0])))
        v_k = to_vec3(entry[1], default_val) if is_vec3 else float(entry[1])
        ease_k = str(entry[2]).strip().lower() if len(entry) >= 3 and entry[2] else None
        pts.append((t_k, v_k, ease_k))

    if not pts:
        return to_vec3(default_val) if is_vec3 else float(default_val)

    pts.sort(key=lambda item: item[0])
    t = max(0.0, min(1.0, float(t_norm)))

    if t <= pts[0][0] or len(pts) == 1:
        return pts[0][1]
    if t >= pts[-1][0]:
        return pts[-1][1]

    for i in range(len(pts) - 1):
        t0, v0, e0 = pts[i]
        t1, v1, _e1 = pts[i + 1]
        if t0 <= t <= t1:
            span = t1 - t0
            if span <= 1e-9:
                return v1
            u = (t - t0) / span
            seg_ease = e0 or "ease_in_out"
            w = eval_easing(u, seg_ease)
            if is_vec3:
                return (
                    v0[0] + (v1[0] - v0[0]) * w,
                    v0[1] + (v1[1] - v0[1]) * w,
                    v0[2] + (v1[2] - v0[2]) * w,
                )
            return v0 + (v1 - v0) * w

    return pts[-1][1]


def set_bsdf_input(bsdf, names, value):
    for key in names:
        if key in bsdf.inputs:
            bsdf.inputs[key].default_value = value
            return True
    return False


def make_matte_material(name, rgba=(0.72, 0.70, 0.67, 1.0), roughness=0.72, specular=0.25):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.diffuse_color = rgba
    nodes = mat.node_tree.nodes
    bsdf = nodes.get("Principled BSDF")
    if bsdf:
        set_bsdf_input(bsdf, ("Base Color",), rgba)
        set_bsdf_input(bsdf, ("Roughness",), roughness)
        set_bsdf_input(bsdf, ("Specular IOR Level", "Specular"), specular)
    return mat


def make_pbr_material(name, spec):
    """Build a declarative PBR Principled BSDF material from a preset name or structured dict."""
    if isinstance(spec, str):
        key = spec.strip().lower()
        params = dict(PBR_PRESETS.get(key, PBR_PRESETS["matte"]))
    elif isinstance(spec, dict):
        params = dict(PBR_PRESETS["matte"])
        if "base_color" in spec:
            params["base_color"] = parse_rgba(spec["base_color"], params["base_color"])
        if "metallic" in spec:
            params["metallic"] = clamp(spec["metallic"], 0.0, 1.0, params["metallic"])
        if "roughness" in spec:
            params["roughness"] = clamp(spec["roughness"], 0.0, 1.0, params["roughness"])
        if "transmission" in spec:
            params["transmission"] = clamp(spec["transmission"], 0.0, 1.0, params["transmission"])
        if "ior" in spec:
            params["ior"] = clamp(spec["ior"], 1.0, 2.5, params["ior"])
        if "coat" in spec:
            params["coat"] = clamp(spec["coat"], 0.0, 1.0, params["coat"])
        if "specular" in spec:
            params["specular"] = clamp(spec["specular"], 0.0, 1.0, params["specular"])
    else:
        params = dict(PBR_PRESETS["matte"])

    rgba = parse_rgba(params["base_color"])
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.diffuse_color = rgba
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        set_bsdf_input(bsdf, ("Base Color",), rgba)
        set_bsdf_input(bsdf, ("Metallic",), float(params["metallic"]))
        set_bsdf_input(bsdf, ("Roughness",), float(params["roughness"]))
        set_bsdf_input(bsdf, ("Transmission Weight", "Transmission"), float(params["transmission"]))
        set_bsdf_input(bsdf, ("IOR",), float(params["ior"]))
        set_bsdf_input(bsdf, ("Coat Weight", "Clearcoat"), float(params["coat"]))
        set_bsdf_input(bsdf, ("Specular IOR Level", "Specular"), float(params["specular"]))
    return mat


def apply_material_to_hierarchy(root_obj, mat):
    targets = [root_obj] + list(root_obj.children_recursive)
    for obj in targets:
        if obj.type == "MESH":
            obj.data.materials.clear()
            obj.data.materials.append(mat)


def normalize_part_name(raw_name):
    s = str(raw_name or "").strip().lower()
    return re.sub(r"\.\d{3}$", "", s)


def match_part_pattern(obj, patterns):
    """Match a mesh object against pattern keys (exact case-insensitive first, then longest substring)."""
    candidates = [
        normalize_part_name(obj.name),
        normalize_part_name(getattr(obj.data, "name", "")),
    ]
    # 1. Exact match
    for pat in patterns:
        p = str(pat).strip().lower()
        if not p:
            continue
        if p in candidates:
            return pat
    # 2. Longest substring match
    best_pat = None
    best_len = -1
    for pat in patterns:
        p = str(pat).strip().lower()
        if not p:
            continue
        if any(p in c for c in candidates):
            if len(p) > best_len:
                best_len = len(p)
                best_pat = pat
    return best_pat


def apply_part_materials(root_obj, asset_name, part_materials):
    if not isinstance(part_materials, dict) or not part_materials:
        return
    mat_cache = {}
    patterns = list(part_materials.keys())
    targets = [root_obj] + list(root_obj.children_recursive)
    for obj in targets:
        if obj.type != "MESH":
            continue
        matched_pat = match_part_pattern(obj, patterns)
        if matched_pat is None:
            continue
        if matched_pat not in mat_cache:
            mat_cache[matched_pat] = make_pbr_material(
                f"{asset_name}_PartMat_{matched_pat}", part_materials[matched_pat]
            )
        obj.data.materials.clear()
        obj.data.materials.append(mat_cache[matched_pat])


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
    if p == "humanoid_mannequin":
        return create_humanoid_mannequin(name)

    root = bpy.data.objects.new(name, None)
    bpy.context.collection.objects.link(root)

    if p == "cube":
        bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.0))
    elif p == "sphere":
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


def make_grid_floor_material(name="PrevizGridFloorMat", base_hex="#0C0F14", line_hex="#1E2633", step=0.5, line_width=0.012):
    """Procedural 0.5m technical grid floor shader."""
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    tree = mat.node_tree
    tree.nodes.clear()

    out = tree.nodes.new("ShaderNodeOutputMaterial")
    tex_coord = tree.nodes.new("ShaderNodeTexCoord")
    sep = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(tex_coord.outputs["Object"], sep.inputs["Vector"])

    def axis_line_mask(axis_socket):
        wrap = tree.nodes.new("ShaderNodeMath")
        wrap.operation = "WRAP"
        wrap.inputs[1].default_value = -step * 0.5
        wrap.inputs[2].default_value = step * 0.5
        tree.links.new(axis_socket, wrap.inputs[0])

        absv = tree.nodes.new("ShaderNodeMath")
        absv.operation = "ABSOLUTE"
        tree.links.new(wrap.outputs["Value"], absv.inputs[0])

        lt = tree.nodes.new("ShaderNodeMath")
        lt.operation = "LESS_THAN"
        lt.inputs[1].default_value = line_width
        tree.links.new(absv.outputs["Value"], lt.inputs[0])
        return lt.outputs["Value"]

    mx = axis_line_mask(sep.outputs["X"])
    my = axis_line_mask(sep.outputs["Y"])
    comb = tree.nodes.new("ShaderNodeMath")
    comb.operation = "MAXIMUM"
    tree.links.new(mx, comb.inputs[0])
    tree.links.new(my, comb.inputs[1])

    base_bsdf = tree.nodes.new("ShaderNodeBsdfPrincipled")
    set_bsdf_input(base_bsdf, ("Base Color",), hex_to_linear_rgba(base_hex))
    set_bsdf_input(base_bsdf, ("Roughness",), 0.85)
    set_bsdf_input(base_bsdf, ("Specular IOR Level", "Specular"), 0.25)

    line_bsdf = tree.nodes.new("ShaderNodeBsdfPrincipled")
    set_bsdf_input(line_bsdf, ("Base Color",), hex_to_linear_rgba(line_hex))
    set_bsdf_input(line_bsdf, ("Roughness",), 0.55)
    set_bsdf_input(line_bsdf, ("Specular IOR Level", "Specular"), 0.35)

    mix = tree.nodes.new("ShaderNodeMixShader")
    tree.links.new(comb.outputs["Value"], mix.inputs["Fac"])
    tree.links.new(base_bsdf.outputs["BSDF"], mix.inputs[1])
    tree.links.new(line_bsdf.outputs["BSDF"], mix.inputs[2])
    tree.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def add_ground_plane(scene_cfg, style, environment="default"):
    if scene_cfg.get("ground", True) is False:
        return None
    ground_size = float(scene_cfg.get("ground_size", 40.0))
    ground_z = float(scene_cfg.get("ground_z", 0.0))
    bpy.ops.mesh.primitive_plane_add(size=ground_size, location=(0.0, 0.0, ground_z))
    plane = bpy.context.active_object
    plane.name = "PrevizGround"

    if environment == "studio_light":
        mat = make_matte_material("StudioShadowCatcherMat", (0.85, 0.85, 0.85, 1.0), roughness=0.92, specular=0.1)
        plane.data.materials.append(mat)
        try:
            plane.is_shadow_catcher = True
        except Exception:
            pass
        return plane

    if environment == "dark_lookdev":
        mat = make_matte_material(
            "DarkLookdevFloorMat",
            hex_to_linear_rgba("#0C0F14"),
            roughness=0.62,
            specular=0.32,
        )
        plane.data.materials.append(mat)
        return plane

    if environment == "grid":
        mat = make_grid_floor_material("PrevizGridFloorMat", "#0C0F14", "#1E2633", step=0.5, line_width=0.012)
        plane.data.materials.append(mat)
        return plane

    color = (0.28, 0.27, 0.26, 1.0) if style != "wireframe" else (0.10, 0.11, 0.13, 1.0)
    mat = make_matte_material("PrevizGroundMat", color, roughness=0.92)
    plane.data.materials.append(mat)
    return plane


def add_area_light(name, loc, rot, energy, color, size=3.5, size_y=None, hide_camera=False):
    ldata = bpy.data.lights.new(name=name, type="AREA")
    ldata.energy = float(energy)
    ldata.color = color
    if size_y is not None:
        ldata.shape = "RECTANGLE"
        ldata.size = float(size)
        ldata.size_y = float(size_y)
    else:
        ldata.size = float(size)
    lobj = bpy.data.objects.new(name=name, object_data=ldata)
    lobj.location = loc
    lobj.rotation_euler = rot
    if hide_camera:
        try:
            lobj.visible_camera = False
        except Exception:
            pass
    bpy.context.collection.objects.link(lobj)
    return lobj


def add_negative_fill_flags():
    """Camera/shadow/diffuse-invisible matte-black flags for crisp specular reflections on glass/metal."""
    neg_mat = make_matte_material("NegativeFillMat", (0.005, 0.005, 0.005, 1.0), roughness=1.0, specular=0.0)
    flags = [
        ("NegFillLeft", (-4.8, 0.2, 2.2), (math.radians(90), 0.0, math.radians(-85)), (3.2, 3.8, 1.0)),
        ("NegFillRight", (4.8, 0.8, 2.2), (math.radians(90), 0.0, math.radians(85)), (3.2, 3.8, 1.0)),
    ]
    for name, loc, rot, scl in flags:
        bpy.ops.mesh.primitive_plane_add(size=1.0, location=loc)
        flag = bpy.context.active_object
        flag.name = name
        flag.rotation_euler = rot
        flag.scale = scl
        flag.data.materials.clear()
        flag.data.materials.append(neg_mat)
        for attr in ("visible_camera", "visible_shadow", "visible_diffuse"):
            try:
                setattr(flag, attr, False)
            except Exception:
                pass


def setup_studio_lights():
    lights = [
        ("KeyLight", (5.0, -5.5, 6.5), (math.radians(52), 0.0, math.radians(42)), 520.0, 3.5, (1.0, 0.96, 0.90)),
        ("FillLight", (-5.5, -3.5, 4.0), (math.radians(65), 0.0, math.radians(-58)), 220.0, 4.5, (0.85, 0.92, 1.0)),
        ("RimLight", (0.0, 6.0, 4.8), (math.radians(122), 0.0, 0.0), 340.0, 3.0, (1.0, 0.98, 0.95)),
    ]
    for name, loc, rot, energy, size, color in lights:
        add_area_light(name, loc, rot, energy, color, size=size, hide_camera=False)


def setup_lookdev_environment(scene, environment):
    if scene.world:
        scene.world.use_nodes = True
        bg = scene.world.node_tree.nodes.get("Background")
    else:
        bg = None

    if environment == "studio_light":
        scene.render.film_transparent = True
        scene.render.image_settings.color_mode = "RGBA"
        if bg:
            bg.inputs["Color"].default_value = (0.88, 0.90, 0.94, 1.0)
            bg.inputs["Strength"].default_value = 0.55
        # Warm key (~5200K) + cool rim + soft overhead fill + negative-fill flags
        add_area_light(
            "StudioWarmKey",
            (4.8, -4.5, 5.2),
            (math.radians(54), 0.0, math.radians(46)),
            640.0,
            (1.0, 0.93, 0.84),
            size=2.4,
            size_y=4.8,
            hide_camera=True,
        )
        add_area_light(
            "StudioCoolRim",
            (-4.2, 4.8, 4.4),
            (math.radians(118), 0.0, math.radians(-38)),
            420.0,
            (0.82, 0.91, 1.0),
            size=1.8,
            size_y=4.2,
            hide_camera=True,
        )
        add_area_light(
            "StudioOverheadFill",
            (0.0, -1.0, 7.2),
            (math.radians(8), 0.0, 0.0),
            210.0,
            (0.97, 0.98, 1.0),
            size=4.5,
            size_y=4.5,
            hide_camera=True,
        )
        add_negative_fill_flags()
        return

    if environment == "dark_lookdev":
        scene.render.film_transparent = False
        scene.render.image_settings.color_mode = "RGB"
        if bg:
            bg.inputs["Color"].default_value = hex_to_linear_rgba("#0C0F14")
            bg.inputs["Strength"].default_value = 0.18
        # Two camera-invisible softbox strips + subtle top kicker + negative-fill flags
        add_area_light(
            "SoftboxKeyStrip",
            (4.5, -4.2, 4.6),
            (math.radians(56), 0.0, math.radians(48)),
            580.0,
            (1.0, 0.95, 0.89),
            size=1.6,
            size_y=5.2,
            hide_camera=True,
        )
        add_area_light(
            "SoftboxRimStrip",
            (-4.4, 4.6, 4.2),
            (math.radians(116), 0.0, math.radians(-42)),
            460.0,
            (0.84, 0.92, 1.0),
            size=1.5,
            size_y=5.0,
            hide_camera=True,
        )
        add_area_light(
            "SoftboxTopKicker",
            (0.0, 0.8, 6.8),
            (math.radians(-6), 0.0, 0.0),
            160.0,
            (0.95, 0.97, 1.0),
            size=3.2,
            size_y=1.6,
            hide_camera=True,
        )
        add_negative_fill_flags()
        return

    if environment == "grid":
        scene.render.film_transparent = False
        scene.render.image_settings.color_mode = "RGB"
        if bg:
            bg.inputs["Color"].default_value = hex_to_linear_rgba("#0C0F14")
            bg.inputs["Strength"].default_value = 0.35
        add_area_light("GridKey", (5.0, -5.5, 6.5), (math.radians(52), 0.0, math.radians(42)), 520.0, (1.0, 0.96, 0.90), size=3.5, hide_camera=True)
        add_area_light("GridFill", (-5.5, -3.5, 4.0), (math.radians(65), 0.0, math.radians(-58)), 240.0, (0.85, 0.92, 1.0), size=4.5, hide_camera=True)
        add_area_light("GridRim", (0.0, 6.0, 4.8), (math.radians(122), 0.0, 0.0), 340.0, (1.0, 0.98, 0.95), size=3.0, hide_camera=True)
        return

    # Default lighting for lookdev if environment == "default"
    if bg:
        bg.inputs["Color"].default_value = (0.09, 0.09, 0.10, 1.0)
        bg.inputs["Strength"].default_value = 0.65
    setup_studio_lights()


def reset_cycles_to_cpu(scene):
    scene.cycles.device = "CPU"
    try:
        cycles_addon = bpy.context.preferences.addons.get("cycles")
        if cycles_addon is not None:
            prefs = cycles_addon.preferences
            prefs.compute_device_type = "NONE"
            prefs.get_devices()
            for dev in prefs.devices:
                dev.use = False
    except Exception:
        pass


def configure_cycles_device(scene, requested_device="cpu"):
    requested = str(requested_device or "cpu").strip().lower()
    if requested == "cpu":
        reset_cycles_to_cpu(scene)
        print("[previz] Cycles device: CPU (requested)", flush=True)
        return ("CPU", False)

    if requested == "auto":
        backends = ["OPTIX", "CUDA"]
    elif requested == "optix":
        backends = ["OPTIX"]
    elif requested == "cuda":
        backends = ["CUDA"]
    else:
        backends = ["OPTIX", "CUDA"]

    try:
        cycles_addon = bpy.context.preferences.addons.get("cycles")
        if cycles_addon is None:
            raise RuntimeError("Cycles addon preferences unavailable")
        prefs = cycles_addon.preferences
        for backend in backends:
            try:
                prefs.compute_device_type = backend
                prefs.get_devices()
                gpu_names = []
                for dev in prefs.devices:
                    if dev.type == backend:
                        dev.use = True
                        gpu_names.append(dev.name)
                    else:
                        dev.use = False
                if gpu_names:
                    scene.cycles.device = "GPU"
                    print(f"[previz] Cycles device: GPU ({backend}: {', '.join(gpu_names)})", flush=True)
                    return (backend, True)
            except Exception as exc:
                print(f"[previz] Cycles backend {backend} unavailable: {exc}", flush=True)
    except Exception as exc:
        print(f"[previz] Cycles GPU probe failed: {exc}", flush=True)

    reset_cycles_to_cpu(scene)
    print(f"[previz] Cycles device: CPU (fallback from '{requested}'; no compatible GPU detected)", flush=True)
    return ("CPU", False)


def configure_cycles_denoising(scene, denoise=False, gpu_active=False):
    if not denoise:
        scene.cycles.use_denoising = False
        try:
            scene.cycles.denoising_use_gpu = False
        except Exception:
            pass
        return
    try:
        scene.cycles.use_denoising = True
    except Exception:
        pass
    try:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
    except Exception:
        pass
    try:
        scene.cycles.denoising_prefilter = "ACCURATE"
    except Exception:
        pass
    try:
        scene.cycles.denoising_use_gpu = bool(gpu_active)
    except Exception:
        pass


def setup_camera_rig(scene, cam_cfg, frame_start, frame_end):
    cam_data = bpy.data.cameras.new(name="PrevizCamera")
    cam_data.lens = float(cam_cfg.get("lens_mm", 35.0)) if not is_track(cam_cfg.get("lens_mm")) else float(eval_track(cam_cfg.get("lens_mm"), 0.0, 35.0))
    cam_data.clip_start = max(1e-4, float(cam_cfg.get("clip_start", 0.05)))
    cam_data.clip_end = max(cam_data.clip_start + 0.1, float(cam_cfg.get("clip_end", 500.0)))
    cam_obj = bpy.data.objects.new(name="PrevizCamera", object_data=cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    target_obj = bpy.data.objects.new(name="CameraTarget", object_data=None)
    bpy.context.collection.objects.link(target_obj)

    track = cam_obj.constraints.new(type="TRACK_TO")
    track.target = target_obj
    track.track_axis = "TRACK_NEGATIVE_Z"
    track.up_axis = "UP_Y"

    def spherical_pos(tgt_vec, az_deg, dist, el_deg):
        az = math.radians(az_deg)
        el = math.radians(el_deg)
        horiz = dist * math.cos(el)
        x = tgt_vec.x + horiz * math.sin(az)
        y = tgt_vec.y - horiz * math.cos(az)
        z = tgt_vec.z + dist * math.sin(el)
        return Vector((x, y, z))

    # Multi-segment piecewise eased camera tracks on any of: distance, elevation_deg, angle_deg, lens_mm, target
    track_fields = ("distance", "elevation_deg", "angle_deg", "lens_mm", "target")
    if any(is_track(cam_cfg.get(k)) for k in track_fields):
        default_target = (0.0, 0.0, 0.8)
        default_dist = 5.5
        default_elev = 22.0
        default_az = float(cam_cfg.get("start_angle_deg", -35.0))
        default_lens = 35.0

        dist_spec = cam_cfg.get("distance", default_dist)
        elev_spec = cam_cfg.get("elevation_deg", default_elev)
        angle_spec = cam_cfg.get("angle_deg", default_az)
        lens_spec = cam_cfg.get("lens_mm", default_lens)
        target_spec = cam_cfg.get("target", default_target)

        denom = max(1, frame_end - frame_start)
        for fr in range(frame_start, frame_end + 1):
            t_norm = (fr - frame_start) / float(denom)
            tgt = Vector(eval_track(target_spec, t_norm, default_target, is_vec3=True))
            dist = eval_track(dist_spec, t_norm, default_dist)
            elev = eval_track(elev_spec, t_norm, default_elev)
            az = eval_track(angle_spec, t_norm, default_az)
            lens = eval_track(lens_spec, t_norm, default_lens)

            target_obj.location = tgt
            target_obj.keyframe_insert(data_path="location", frame=fr)
            cam_obj.location = spherical_pos(tgt, az, dist, elev)
            cam_obj.keyframe_insert(data_path="location", frame=fr)
            cam_data.lens = max(8.0, float(lens))
            cam_data.keyframe_insert(data_path="lens", frame=fr)

        set_fcurve_interpolation(cam_obj, "linear")
        set_fcurve_interpolation(target_obj, "linear")
        set_fcurve_interpolation(cam_data, "linear")
        return cam_obj, target_obj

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
    start_az_deg = float(cam_cfg.get("start_angle_deg", -35.0))

    if preset == "static":
        pos = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(target, start_az_deg, distance, elev_deg)))
        cam_obj.location = pos
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)

    elif preset == "orbit":
        angle_deg = float(cam_cfg.get("angle_deg", 90.0))
        steps = max(4, min(24, int(abs(angle_deg) / 10.0) + 2))
        for i in range(steps + 1):
            frac = i / float(steps)
            fr = int(round(frame_start + frac * (frame_end - frame_start)))
            az = start_az_deg + frac * angle_deg
            cam_obj.location = spherical_pos(target, az, distance, elev_deg)
            cam_obj.keyframe_insert(data_path="location", frame=fr)

    elif preset in ("dolly_in", "dolly_out"):
        d_start = float(cam_cfg.get("distance", 7.2 if preset == "dolly_in" else 3.2))
        d_end = float(cam_cfg.get("end_distance", 3.2 if preset == "dolly_in" else 7.2))
        p0 = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(target, start_az_deg, d_start, elev_deg)))
        p1 = Vector(to_vec3(cam_cfg.get("end_pos"), spherical_pos(target, start_az_deg, d_end, elev_deg)))
        cam_obj.location = p0
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = p1
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    elif preset in ("pan_left", "pan_right"):
        sign = -1.0 if preset == "pan_left" else 1.0
        span = float(cam_cfg.get("pan_span", 2.4)) * sign
        cam_obj.location = Vector(to_vec3(cam_cfg.get("start_pos"), spherical_pos(target, 0.0, distance, elev_deg)))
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
            cam_obj.location = spherical_pos(target, start_az_deg, distance, el)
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
        p0 = spherical_pos(target, 38.0, distance * 1.05, 32.0)
        p1 = spherical_pos(target, 44.0, distance * 0.90, 28.0)
        cam_obj.location = p0
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = p1
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    else:
        cam_obj.location = spherical_pos(target, start_az_deg, distance, elev_deg)
        cam_obj.keyframe_insert(data_path="location", frame=frame_start)
        cam_obj.location = spherical_pos(target, start_az_deg + 45.0, distance, elev_deg)
        cam_obj.keyframe_insert(data_path="location", frame=frame_end)

    set_fcurve_interpolation(cam_obj, easing)
    set_fcurve_interpolation(target_obj, easing)
    return cam_obj, target_obj


def apply_part_in_reveals(root_obj, part_in_list, frame_start, frame_end):
    """Animate named child parts popping smoothly from scale 0 -> 1 at normalized time t_norm."""
    if not isinstance(part_in_list, list) or not part_in_list:
        return

    rules = {}
    for entry in part_in_list:
        if not isinstance(entry, (list, tuple)) or len(entry) < 2:
            continue
        pat = str(entry[0]).strip().lower()
        if not pat:
            continue
        t_in = max(0.0, min(1.0, float(entry[1])))
        pop_dur = clamp(entry[2], 0.01, 0.5, 0.08) if len(entry) >= 3 else 0.08
        rules[pat] = (t_in, pop_dur)

    if not rules:
        return

    patterns = list(rules.keys())
    meshes = [o for o in ([root_obj] + list(root_obj.children_recursive)) if o.type == "MESH"]
    orig_scales = [tuple(obj.scale) for obj in meshes]
    denom = max(1, frame_end - frame_start)

    for obj, orig_scale in zip(meshes, orig_scales):
        matched_pat = match_part_pattern(obj, patterns)
        if matched_pat is None:
            continue
        t_in, pop_dur = rules[matched_pat]
        for fr in range(frame_start, frame_end + 1):
            t_norm = (fr - frame_start) / float(denom)
            if t_norm < t_in:
                obj.scale = (0.0, 0.0, 0.0)
                obj.hide_render = True
            elif t_norm < t_in + pop_dur:
                u = (t_norm - t_in) / pop_dur
                f = eval_easing(u, "power3_out")
                obj.scale = (orig_scale[0] * f, orig_scale[1] * f, orig_scale[2] * f)
                obj.hide_render = False
            else:
                obj.scale = orig_scale
                obj.hide_render = False
            obj.keyframe_insert(data_path="scale", frame=fr)
            obj.keyframe_insert(data_path="hide_render", frame=fr)
        set_fcurve_interpolation(obj, "linear")


def apply_build_z_reveal(root_obj, asset_name, build_z_track, frame_start, frame_end):
    """Vertical shader sweep: solid/PBR material below z_threshold, wireframe accent above."""
    if not is_track(build_z_track):
        return

    meshes = [o for o in ([root_obj] + list(root_obj.children_recursive)) if o.type == "MESH"]
    denom = max(1, frame_end - frame_start)
    processed_mats = {}

    for obj in meshes:
        if len(obj.data.materials) == 0:
            obj.data.materials.append(make_matte_material(f"{asset_name}_BuildZBase"))
        for slot_idx, mat in enumerate(list(obj.data.materials)):
            if mat is None:
                continue
            mat_id = mat.name
            if mat_id not in processed_mats:
                cloned = mat.copy()
                cloned.name = f"{mat.name}_BuildZ"
                cloned.use_nodes = True
                tree = cloned.node_tree
                out_node = None
                for n in tree.nodes:
                    if n.type == "OUTPUT_MATERIAL":
                        out_node = n
                        break
                if out_node is None:
                    out_node = tree.nodes.new("ShaderNodeOutputMaterial")

                orig_surface = None
                if out_node.inputs["Surface"].is_linked:
                    orig_surface = out_node.inputs["Surface"].links[0].from_socket
                else:
                    bsdf = tree.nodes.get("Principled BSDF") or tree.nodes.new("ShaderNodeBsdfPrincipled")
                    orig_surface = bsdf.outputs["BSDF"]

                geom = tree.nodes.new("ShaderNodeNewGeometry")
                sep = tree.nodes.new("ShaderNodeSeparateXYZ")
                tree.links.new(geom.outputs["Position"], sep.inputs["Vector"])

                val_node = tree.nodes.new("ShaderNodeValue")
                val_node.name = "BuildZThreshold"
                for fr in range(frame_start, frame_end + 1):
                    t_norm = (fr - frame_start) / float(denom)
                    z_val = eval_track(build_z_track, t_norm, 0.0)
                    val_node.outputs[0].default_value = float(z_val)
                    val_node.outputs[0].keyframe_insert(data_path="default_value", frame=fr)

                sub = tree.nodes.new("ShaderNodeMath")
                sub.operation = "SUBTRACT"
                tree.links.new(sep.outputs["Z"], sub.inputs[0])
                tree.links.new(val_node.outputs[0], sub.inputs[1])

                rng = tree.nodes.new("ShaderNodeMapRange")
                rng.clamp = True
                rng.inputs["From Min"].default_value = 0.0
                rng.inputs["From Max"].default_value = 0.015
                rng.inputs["To Min"].default_value = 0.0
                rng.inputs["To Max"].default_value = 1.0
                tree.links.new(sub.outputs["Value"], rng.inputs["Value"])

                wf = tree.nodes.new("ShaderNodeWireframe")
                wf.inputs["Size"].default_value = 0.012
                transp = tree.nodes.new("ShaderNodeBsdfTransparent")
                emis = tree.nodes.new("ShaderNodeEmission")
                emis.inputs["Color"].default_value = (0.25, 0.72, 1.0, 1.0)
                emis.inputs["Strength"].default_value = 1.6

                wire_mix = tree.nodes.new("ShaderNodeMixShader")
                tree.links.new(wf.outputs["Fac"], wire_mix.inputs["Fac"])
                tree.links.new(transp.outputs["BSDF"], wire_mix.inputs[1])
                tree.links.new(emis.outputs["Emission"], wire_mix.inputs[2])

                final_mix = tree.nodes.new("ShaderNodeMixShader")
                tree.links.new(rng.outputs["Result"], final_mix.inputs["Fac"])
                tree.links.new(orig_surface, final_mix.inputs[1])
                tree.links.new(wire_mix.outputs["Shader"], final_mix.inputs[2])
                tree.links.new(final_mix.outputs["Shader"], out_node.inputs["Surface"])

                processed_mats[mat_id] = cloned
            obj.data.materials[slot_idx] = processed_mats[mat_id]


def configure_render_engine(scene, style, job):
    norm_style = str(style or "clay").strip().lower()
    environment = str(job.get("environment") or ("dark_lookdev" if norm_style == "lookdev" else "default")).strip().lower()
    cycles_samples = int(job.get("samples", 48 if norm_style == "lookdev" else 12))
    requested_device = job.get("device", "auto" if norm_style == "lookdev" else "cpu")
    denoise = bool(job.get("denoise", norm_style == "lookdev"))
    seed = int(job.get("seed", 7))

    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.film_transparent = False

    if norm_style == "lookdev":
        try:
            scene.view_settings.view_transform = "AgX"
            try:
                scene.view_settings.look = "AgX - Base Contrast"
            except Exception:
                pass
        except Exception:
            try:
                scene.view_settings.view_transform = "Standard"
            except Exception:
                pass

        scene.render.engine = "CYCLES"
        backend, gpu_active = configure_cycles_device(scene, requested_device)
        scene.cycles.samples = max(4, min(256, cycles_samples))
        scene.cycles.use_adaptive_sampling = True
        try:
            scene.cycles.adaptive_threshold = 0.02
        except Exception:
            pass
        scene.cycles.max_bounces = 8
        scene.cycles.diffuse_bounces = 3
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 8
        scene.cycles.transparent_max_bounces = 8
        scene.cycles.volume_bounces = 0
        try:
            scene.cycles.sample_clamp_indirect = 10.0
        except Exception:
            pass
        scene.cycles.seed = seed
        try:
            scene.cycles.use_animated_seed = False
        except Exception:
            pass
        configure_cycles_denoising(scene, denoise=denoise, gpu_active=gpu_active)
        setup_lookdev_environment(scene, environment)
        return ("CYCLES", backend, gpu_active)

    try:
        scene.view_settings.view_transform = "Standard"
    except Exception:
        try:
            scene.view_settings.view_transform = "AgX"
        except Exception:
            pass

    if norm_style == "lit":
        scene.render.engine = "CYCLES"
        backend, gpu_active = configure_cycles_device(scene, requested_device)
        scene.cycles.samples = max(4, min(256, cycles_samples))
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.max_bounces = 2
        scene.cycles.diffuse_bounces = 1
        scene.cycles.glossy_bounces = 1
        scene.cycles.transmission_bounces = 0
        scene.cycles.transparent_max_bounces = 2
        scene.cycles.seed = seed
        try:
            scene.cycles.use_animated_seed = False
        except Exception:
            pass
        configure_cycles_denoising(scene, denoise=denoise, gpu_active=gpu_active)
        if environment in ("studio_light", "dark_lookdev", "grid"):
            setup_lookdev_environment(scene, environment)
        else:
            if scene.world:
                scene.world.use_nodes = True
                bg = scene.world.node_tree.nodes.get("Background")
                if bg:
                    bg.inputs["Color"].default_value = (0.09, 0.09, 0.10, 1.0)
                    bg.inputs["Strength"].default_value = 0.65
            setup_studio_lights()
        return ("CYCLES", backend, gpu_active)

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
    return ("BLENDER_WORKBENCH", "WORKBENCH", False)


def fallback_to_cycles_clay(scene, seed=7):
    scene.render.engine = "CYCLES"
    reset_cycles_to_cpu(scene)
    scene.cycles.samples = 8
    scene.cycles.max_bounces = 2
    scene.cycles.diffuse_bounces = 1
    scene.cycles.glossy_bounces = 0
    configure_cycles_denoising(scene, denoise=False, gpu_active=False)
    scene.cycles.seed = int(seed)
    try:
        scene.cycles.use_animated_seed = False
    except Exception:
        pass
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
    reset_cycles_to_cpu(scene)
    scene.cycles.samples = 1
    scene.cycles.max_bounces = 0
    configure_cycles_denoising(scene, denoise=False, gpu_active=False)
    scene.render.film_transparent = False
    scene.render.image_settings.color_mode = "RGB"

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


DEFAULT_CHECK_THRESHOLDS = {
    "frame_edge_margin": 0.02,
    "tiny_area_ratio": 0.0025,
    "tiny_span_ratio": 0.05,
    "ground_penetration_warn_m": 0.02,
    "ground_penetration_error_m": 0.05,
    "ground_float_warn_m": 0.05,
    "ground_float_error_m": None,
    "overlap_warn_m": 0.01,
    "overlap_error_m": 0.05,
    "overlap_min_volume_ratio": 0.005,
    "camera_pos_warn_step_m": 1.0,
    "camera_pos_warn_speed_mps": 12.0,
    "camera_pos_hard_warn_step_m": 2.0,
    "camera_pos_error_step_m": 2.5,
    "camera_pos_error_speed_mps": 25.0,
    "camera_pos_hard_error_step_m": 5.0,
    "camera_rot_warn_step_deg": 15.0,
    "camera_rot_warn_speed_dps": 180.0,
    "camera_rot_hard_warn_step_deg": 45.0,
    "camera_rot_error_step_deg": 30.0,
    "camera_rot_error_speed_dps": 360.0,
    "camera_rot_hard_error_step_deg": 75.0,
    "max_camera_jump_issues": 10,
}


def compute_sampled_frames(frame_start, frame_end, num_samples=3):
    """Return deduplicated sorted list of evenly spaced 1-based frames spanning [frame_start, frame_end]."""
    start = int(frame_start)
    end = max(start, int(frame_end))
    n = max(1, int(num_samples or 3))
    if n == 1 or start == end:
        return [start]
    if n == 2:
        return [start, end]
    span = end - start
    frames = []
    seen = set()
    for i in range(n):
        fr = int(round(start + (span * i) / float(n - 1)))
        fr = max(start, min(end, fr))
        if fr not in seen:
            seen.add(fr)
            frames.append(fr)
    return frames


def get_object_world_aabb(root_obj, depsgraph=None):
    """Compute world-space (min_xyz, max_xyz) AABB across visible evaluated meshes in root_obj hierarchy."""
    if root_obj is None:
        return None
    children = list(getattr(root_obj, "children_recursive", []) or [])
    targets = [root_obj] + children
    min_x = min_y = min_z = float("inf")
    max_x = max_y = max_z = float("-inf")
    found = False

    for obj in targets:
        if getattr(obj, "type", None) != "MESH":
            continue
        eval_obj = obj.evaluated_get(depsgraph) if (depsgraph is not None and hasattr(obj, "evaluated_get")) else obj
        if getattr(eval_obj, "hide_render", False) or getattr(obj, "hide_render", False):
            continue
        mw = getattr(eval_obj, "matrix_world", None)
        if mw is not None and hasattr(mw, "to_scale"):
            sc = mw.to_scale()
            if max(abs(float(sc.x)), abs(float(sc.y)), abs(float(sc.z))) < 1e-6:
                continue

        box_min = None
        box_max = None

        if hasattr(eval_obj, "to_mesh"):
            mesh = None
            try:
                mesh = eval_obj.to_mesh()
                n_verts = len(mesh.vertices) if mesh is not None else 0
                if n_verts == 0:
                    continue
                if n_verts <= 25000 and mw is not None:
                    try:
                        import numpy as np

                        co = np.empty(n_verts * 3, dtype=np.float64)
                        mesh.vertices.foreach_get("co", co)
                        pts = co.reshape((n_verts, 3))
                        mat = np.array(mw, dtype=np.float64)
                        world_pts = pts @ mat[:3, :3].T + mat[:3, 3]
                        lo = world_pts.min(axis=0)
                        hi = world_pts.max(axis=0)
                        box_min = (float(lo[0]), float(lo[1]), float(lo[2]))
                        box_max = (float(hi[0]), float(hi[1]), float(hi[2]))
                    except Exception:
                        xs, ys, zs = [], [], []
                        for v in mesh.vertices:
                            w = mw @ v.co
                            xs.append(float(w.x))
                            ys.append(float(w.y))
                            zs.append(float(w.z))
                        box_min = (min(xs), min(ys), min(zs))
                        box_max = (max(xs), max(ys), max(zs))
            finally:
                if hasattr(eval_obj, "to_mesh_clear"):
                    try:
                        eval_obj.to_mesh_clear()
                    except Exception:
                        pass

        if box_min is None:
            raw_bb = getattr(eval_obj, "bound_box", None)
            if not raw_bb:
                continue
            xs, ys, zs = [], [], []
            for corner in raw_bb:
                pt = Vector(corner)
                w = (mw @ pt) if (mw is not None and hasattr(mw, "__matmul__")) else pt
                xs.append(float(w.x))
                ys.append(float(w.y))
                zs.append(float(w.z))
            if not xs:
                continue
            box_min = (min(xs), min(ys), min(zs))
            box_max = (max(xs), max(ys), max(zs))

        min_x = min(min_x, box_min[0])
        min_y = min(min_y, box_min[1])
        min_z = min(min_z, box_min[2])
        max_x = max(max_x, box_max[0])
        max_y = max(max_y, box_max[1])
        max_z = max(max_z, box_max[2])
        found = True

    if not found:
        return None
    return ((min_x, min_y, min_z), (max_x, max_y, max_z))


def project_point_to_camera(scene, cam_obj, point):
    """Project a world-space point into normalized camera viewport coordinates (u, v, depth)."""
    vec = Vector(point)
    try:
        from bpy_extras.object_utils import world_to_camera_view

        co = world_to_camera_view(scene, cam_obj, vec)
        return (float(co.x), float(co.y), float(co.z))
    except Exception:
        pass

    inv = cam_obj.matrix_world.inverted()
    local = inv @ vec
    depth = -float(local.z)
    if abs(depth) < 1e-9:
        return (0.5, 0.5, depth)
    cam_data = cam_obj.data
    lens = float(getattr(cam_data, "lens", 35.0))
    sensor_w = float(getattr(cam_data, "sensor_width", 36.0))
    res_x = max(1.0, float(scene.render.resolution_x))
    res_y = max(1.0, float(scene.render.resolution_y))
    aspect = res_x / res_y
    if aspect >= 1.0:
        half_w = sensor_w * 0.5
        half_h = half_w / aspect
    else:
        half_h = sensor_w * 0.5
        half_w = half_h * aspect
    ndc_x = (float(local.x) / depth) * (lens / max(1e-6, half_w))
    ndc_y = (float(local.y) / depth) * (lens / max(1e-6, half_h))
    return (0.5 + 0.5 * ndc_x, 0.5 + 0.5 * ndc_y, depth)


def check_framing_for_asset(scene, cam_obj, asset_name, aabb_min, aabb_max, frame, thresholds=None, projector=None):
    """Evaluate camera frustum framing & near/far clipping for one asset AABB at one frame."""
    th = dict(DEFAULT_CHECK_THRESHOLDS)
    if isinstance(thresholds, dict):
        th.update(thresholds)
    proj_fn = projector if callable(projector) else (lambda pt: project_point_to_camera(scene, cam_obj, pt))

    x0, y0, z0 = aabb_min
    x1, y1, z1 = aabb_max
    corners = [
        (x, y, z)
        for x in (x0, x1)
        for y in (y0, y1)
        for z in (z0, z1)
    ]
    projected = [proj_fn(c) for c in corners]

    cam_data = getattr(cam_obj, "data", None)
    clip_start = float(getattr(cam_data, "clip_start", 0.05))
    clip_end = float(getattr(cam_data, "clip_end", 500.0))

    issues = []
    in_front = [p for p in projected if p[2] > 0.0]
    min_depth = min(p[2] for p in projected)
    max_depth = max(p[2] for p in projected)

    if len(in_front) == 0:
        issues.append(
            {
                "code": "SUBJECT_BEHIND_CAMERA",
                "severity": "error",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" is completely behind the camera at frame {frame} '
                    f"(max depth={max_depth:.3f}m)."
                ),
            }
        )
        return issues, {
            "visible_corners": 0,
            "coverage_ratio": 0.0,
            "behind_camera": True,
            "out_of_frame": True,
            "near_far_clipped": False,
        }

    near_clipped = [p for p in projected if p[2] < clip_start]
    far_clipped = [p for p in projected if p[2] > clip_end]
    near_far_clipped = False

    if near_clipped:
        near_far_clipped = True
        issues.append(
            {
                "code": "SUBJECT_NEAR_CLIP",
                "severity": "error",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" is clipped by the camera near plane at frame {frame} '
                    f"(min depth={min_depth:.3f}m < clip_start={clip_start:.3f}m, "
                    f"{len(near_clipped)}/8 bbox corners clipped)."
                ),
            }
        )

    if far_clipped:
        near_far_clipped = True
        sev = "error" if len(far_clipped) == len(projected) else "warning"
        issues.append(
            {
                "code": "SUBJECT_FAR_CLIP",
                "severity": sev,
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" exceeds the camera far clip plane at frame {frame} '
                    f"(max depth={max_depth:.3f}m > clip_end={clip_end:.3f}m, "
                    f"{len(far_clipped)}/8 bbox corners beyond far clip)."
                ),
            }
        )

    us = [p[0] for p in in_front]
    vs = [p[1] for p in in_front]
    u_min, u_max = min(us), max(us)
    v_min, v_max = min(vs), max(vs)

    vis_u_min = max(0.0, u_min)
    vis_u_max = min(1.0, u_max)
    vis_v_min = max(0.0, v_min)
    vis_v_max = min(1.0, v_max)
    has_overlap = (vis_u_max > vis_u_min) and (vis_v_max > vis_v_min)

    corners_inside = sum(
        1
        for (u, v, d) in projected
        if clip_start <= d <= clip_end and 0.0 <= u <= 1.0 and 0.0 <= v <= 1.0
    )
    coverage_ratio = (vis_u_max - vis_u_min) * (vis_v_max - vis_v_min) if has_overlap else 0.0
    max_span = max(vis_u_max - vis_u_min, vis_v_max - vis_v_min) if has_overlap else 0.0

    out_of_frame = not has_overlap
    if out_of_frame:
        issues.append(
            {
                "code": "SUBJECT_OUT_OF_FRAME",
                "severity": "error",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" is completely outside the camera viewport at frame {frame} '
                    f"(u=[{u_min:.2f}, {u_max:.2f}], v=[{v_min:.2f}, {v_max:.2f}])."
                ),
            }
        )
    else:
        edge_margin = float(th["frame_edge_margin"])
        if (
            u_min < -edge_margin
            or u_max > 1.0 + edge_margin
            or v_min < -edge_margin
            or v_max > 1.0 + edge_margin
        ):
            issues.append(
                {
                    "code": "SUBJECT_PARTIAL_FRAME",
                    "severity": "warning",
                    "frame": int(frame),
                    "object": asset_name,
                    "detail": (
                        f'Subject "{asset_name}" is partially clipped by viewport edges at frame {frame} '
                        f"({corners_inside}/8 bbox corners in frame, "
                        f"u=[{u_min:.2f}, {u_max:.2f}], v=[{v_min:.2f}, {v_max:.2f}])."
                    ),
                }
            )
        tiny_area = float(th["tiny_area_ratio"])
        tiny_span = float(th["tiny_span_ratio"])
        if coverage_ratio < tiny_area and max_span < tiny_span:
            issues.append(
                {
                    "code": "SUBJECT_TINY_IN_FRAME",
                    "severity": "warning",
                    "frame": int(frame),
                    "object": asset_name,
                    "detail": (
                        f'Subject "{asset_name}" is very small in frame at frame {frame} '
                        f"(viewport coverage={coverage_ratio * 100.0:.2f}%, max span={max_span * 100.0:.1f}%)."
                    ),
                }
            )

    return issues, {
        "visible_corners": int(corners_inside),
        "coverage_ratio": round(float(coverage_ratio), 6),
        "behind_camera": False,
        "out_of_frame": bool(out_of_frame),
        "near_far_clipped": bool(near_far_clipped),
    }


def check_ground_contact(asset_name, aabb_min, ground_z, frame, thresholds=None, check_floating=True):
    """Compare subject AABB min_z against the ground plane Z for penetration or floating."""
    th = dict(DEFAULT_CHECK_THRESHOLDS)
    if isinstance(thresholds, dict):
        th.update(thresholds)

    min_z = float(aabb_min[2])
    gz = float(ground_z)
    clearance = min_z - gz
    issues = []

    pen_warn = float(th["ground_penetration_warn_m"])
    pen_err = float(th["ground_penetration_error_m"])
    float_warn = float(th["ground_float_warn_m"])
    float_err = th.get("ground_float_error_m")

    if clearance < -pen_err:
        issues.append(
            {
                "code": "GROUND_PENETRATION",
                "severity": "error",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" penetrates {abs(clearance):.3f}m below ground plane '
                    f"z={gz:.3f}m at frame {frame} (min_z={min_z:.3f}m, error threshold={pen_err:.3f}m)."
                ),
            }
        )
    elif clearance < -pen_warn:
        issues.append(
            {
                "code": "GROUND_PENETRATION",
                "severity": "warning",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" slightly penetrates {abs(clearance):.3f}m below ground plane '
                    f"z={gz:.3f}m at frame {frame} (min_z={min_z:.3f}m, tolerance={pen_warn:.3f}m)."
                ),
            }
        )
    elif check_floating and float_err is not None and clearance > float(float_err):
        issues.append(
            {
                "code": "GROUND_FLOATING",
                "severity": "error",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" floats {clearance:.3f}m above ground plane '
                    f"z={gz:.3f}m at frame {frame} (min_z={min_z:.3f}m, error threshold={float(float_err):.3f}m)."
                ),
            }
        )
    elif check_floating and clearance > float_warn:
        issues.append(
            {
                "code": "GROUND_FLOATING",
                "severity": "warning",
                "frame": int(frame),
                "object": asset_name,
                "detail": (
                    f'Subject "{asset_name}" floats {clearance:.3f}m above ground plane '
                    f"z={gz:.3f}m at frame {frame} (min_z={min_z:.3f}m, tolerance={float_warn:.3f}m)."
                ),
            }
        )

    return issues, clearance


def check_aabb_overlaps(frame_aabbs, frame, thresholds=None):
    """Pairwise world-space AABB overlap check across distinct staged subject objects."""
    th = dict(DEFAULT_CHECK_THRESHOLDS)
    if isinstance(thresholds, dict):
        th.update(thresholds)

    warn_m = float(th["overlap_warn_m"])
    err_m = float(th["overlap_error_m"])
    min_vol_ratio = float(th["overlap_min_volume_ratio"])

    issues = []
    pairs_checked = 0
    overlap_count = 0
    max_penetration = 0.0

    n = len(frame_aabbs)
    for i in range(n):
        name_a, min_a, max_a = frame_aabbs[i]
        vol_a = max(0.0, (max_a[0] - min_a[0]) * (max_a[1] - min_a[1]) * (max_a[2] - min_a[2]))
        for j in range(i + 1, n):
            pairs_checked += 1
            name_b, min_b, max_b = frame_aabbs[j]
            ox = min(max_a[0], max_b[0]) - max(min_a[0], min_b[0])
            oy = min(max_a[1], max_b[1]) - max(min_a[1], min_b[1])
            oz = min(max_a[2], max_b[2]) - max(min_a[2], min_b[2])
            if ox <= 0.0 or oy <= 0.0 or oz <= 0.0:
                continue

            min_pen = min(ox, oy, oz)
            vol_b = max(0.0, (max_b[0] - min_b[0]) * (max_b[1] - min_b[1]) * (max_b[2] - min_b[2]))
            smaller_vol = min(vol_a, vol_b)
            overlap_vol = ox * oy * oz
            vol_ratio = (overlap_vol / smaller_vol) if smaller_vol > 1e-9 else 0.0

            if min_pen <= warn_m or (vol_ratio < min_vol_ratio and min_pen <= err_m):
                continue

            overlap_count += 1
            if min_pen > max_penetration:
                max_penetration = min_pen

            sev = "error" if min_pen > err_m else "warning"
            issues.append(
                {
                    "code": "MESH_OVERLAP",
                    "severity": sev,
                    "frame": int(frame),
                    "object": f"{name_a} <-> {name_b}",
                    "detail": (
                        f'Objects "{name_a}" and "{name_b}" AABBs overlap at frame {frame} '
                        f"(min axis penetration={min_pen:.3f}m, overlap={ox:.3f}x{oy:.3f}x{oz:.3f}m, "
                        f"smaller-volume overlap={vol_ratio * 100.0:.1f}%)."
                    ),
                }
            )

    return issues, {
        "pairs_checked": pairs_checked,
        "overlap_count": overlap_count,
        "max_penetration_m": round(float(max_penetration), 4),
    }


def _quat_angle_deg(q1, q2):
    """Shortest-arc angular difference in degrees between two unit quaternions (w, x, y, z)."""
    dot = abs(q1[0] * q2[0] + q1[1] * q2[1] + q1[2] * q2[2] + q1[3] * q2[3])
    dot = max(0.0, min(1.0, float(dot)))
    return math.degrees(2.0 * math.acos(dot))


def check_camera_motion(camera_samples, fps, thresholds=None):
    """Detect abrupt camera position or rotation jumps across consecutive frame poses."""
    th = dict(DEFAULT_CHECK_THRESHOLDS)
    if isinstance(thresholds, dict):
        th.update(thresholds)

    fps_val = float(max(1, int(fps or 24)))
    pos_warn_step = float(th["camera_pos_warn_step_m"])
    pos_warn_speed = float(th["camera_pos_warn_speed_mps"])
    pos_hard_warn = float(th["camera_pos_hard_warn_step_m"])
    pos_err_step = float(th["camera_pos_error_step_m"])
    pos_err_speed = float(th["camera_pos_error_speed_mps"])
    pos_hard_err = float(th["camera_pos_hard_error_step_m"])

    rot_warn_step = float(th["camera_rot_warn_step_deg"])
    rot_warn_speed = float(th["camera_rot_warn_speed_dps"])
    rot_hard_warn = float(th["camera_rot_hard_warn_step_deg"])
    rot_err_step = float(th["camera_rot_error_step_deg"])
    rot_err_speed = float(th["camera_rot_error_speed_dps"])
    rot_hard_err = float(th["camera_rot_hard_error_step_deg"])
    max_issues = int(th["max_camera_jump_issues"])

    issues = []
    max_pos_delta = 0.0
    max_pos_speed = 0.0
    max_rot_delta = 0.0
    max_rot_speed = 0.0
    jump_count = 0

    for idx in range(1, len(camera_samples)):
        f1, p1, q1 = camera_samples[idx - 1]
        f2, p2, q2 = camera_samples[idx]
        dt_frames = max(1, int(f2) - int(f1))
        dt_sec = dt_frames / fps_val

        coords = list(p1) + list(p2) + list(q1) + list(q2)
        if any((not math.isfinite(float(c))) for c in coords):
            jump_count += 1
            if len(issues) < max_issues:
                issues.append(
                    {
                        "code": "CAMERA_INVALID_TRANSFORM",
                        "severity": "error",
                        "frame": int(f2),
                        "object": "PrevizCamera",
                        "detail": f"Camera transform contains non-finite values between frames {f1} and {f2}.",
                    }
                )
            continue

        dx = float(p2[0]) - float(p1[0])
        dy = float(p2[1]) - float(p1[1])
        dz = float(p2[2]) - float(p1[2])
        pos_delta = math.sqrt(dx * dx + dy * dy + dz * dz)
        pos_step = pos_delta / float(dt_frames)
        pos_speed = pos_delta / dt_sec

        rot_delta = _quat_angle_deg(q1, q2)
        rot_step = rot_delta / float(dt_frames)
        rot_speed = rot_delta / dt_sec

        if pos_delta > max_pos_delta:
            max_pos_delta = pos_delta
        if pos_speed > max_pos_speed:
            max_pos_speed = pos_speed
        if rot_delta > max_rot_delta:
            max_rot_delta = rot_delta
        if rot_speed > max_rot_speed:
            max_rot_speed = rot_speed

        pos_sev = None
        if (pos_step >= pos_err_step and pos_speed >= pos_err_speed) or pos_step >= pos_hard_err:
            pos_sev = "error"
        elif (pos_step >= pos_warn_step and pos_speed >= pos_warn_speed) or pos_step >= pos_hard_warn:
            pos_sev = "warning"

        if pos_sev:
            jump_count += 1
            if len(issues) < max_issues:
                issues.append(
                    {
                        "code": "CAMERA_POS_JUMP",
                        "severity": pos_sev,
                        "frame": int(f2),
                        "object": "PrevizCamera",
                        "detail": (
                            f"Abrupt camera position jump from frame {f1} to {f2}: "
                            f"delta={pos_delta:.3f}m ({pos_step:.3f}m/frame, {pos_speed:.2f}m/s)."
                        ),
                    }
                )

        rot_sev = None
        if (rot_step >= rot_err_step and rot_speed >= rot_err_speed) or rot_step >= rot_hard_err:
            rot_sev = "error"
        elif (rot_step >= rot_warn_step and rot_speed >= rot_warn_speed) or rot_step >= rot_hard_warn:
            rot_sev = "warning"

        if rot_sev:
            jump_count += 1
            if len(issues) < max_issues:
                issues.append(
                    {
                        "code": "CAMERA_ROT_JUMP",
                        "severity": rot_sev,
                        "frame": int(f2),
                        "object": "PrevizCamera",
                        "detail": (
                            f"Abrupt camera rotation jump from frame {f1} to {f2}: "
                            f"delta={rot_delta:.2f}deg ({rot_step:.2f}deg/frame, {rot_speed:.1f}deg/s)."
                        ),
                    }
                )

    return issues, {
        "steps_checked": max(0, len(camera_samples) - 1),
        "jump_count": jump_count,
        "max_pos_delta_m": round(float(max_pos_delta), 4),
        "max_pos_speed_m_per_sec": round(float(max_pos_speed), 4),
        "max_rot_delta_deg": round(float(max_rot_delta), 4),
        "max_rot_speed_deg_per_sec": round(float(max_rot_speed), 4),
    }


def run_scene_check(scene, cam_obj, staged_assets, job, frame_start, frame_end, fps, ground_obj=None, started_at=None):
    """Run CPU-only geometric sanity checks across sampled frames without rendering pixels."""
    t0 = started_at if started_at is not None else time.perf_counter()
    shot_id = str(job.get("shot_id") or "shot_01")
    num_samples = max(1, int(job.get("check_samples", 3) or 3))
    thresholds = job.get("check_thresholds") if isinstance(job.get("check_thresholds"), dict) else None
    sampled_frames = compute_sampled_frames(frame_start, frame_end, num_samples)

    ground_enabled = job.get("ground", True) is not False
    ground_z = float(job.get("ground_z", 0.0))
    if ground_enabled and ground_obj is not None:
        try:
            ground_z = float(ground_obj.matrix_world.translation.z)
        except Exception:
            pass

    issues = []
    objects_checked = []

    min_visible_corners = None
    min_coverage_ratio = None
    max_coverage_ratio = None
    any_behind_camera = False
    any_out_of_frame = False
    any_near_far_clipped = False

    min_clearance = None
    max_clearance = None
    worst_penetration = 0.0

    total_pairs_checked = 0
    total_overlap_count = 0
    max_overlap_pen = 0.0

    for fr in sampled_frames:
        scene.frame_set(fr)
        depsgraph = bpy.context.evaluated_depsgraph_get() if hasattr(bpy.context, "evaluated_depsgraph_get") else None
        if depsgraph is not None and hasattr(depsgraph, "update"):
            depsgraph.update()

        eval_cam = cam_obj.evaluated_get(depsgraph) if (depsgraph is not None and hasattr(cam_obj, "evaluated_get")) else cam_obj
        frame_aabbs = []

        for entry in staged_assets:
            spec = entry.get("spec") or {}
            if spec.get("check_ignore") is True or str(spec.get("role") or "").strip().lower() in ("backdrop", "environment"):
                continue
            name = entry["name"]
            aabb = get_object_world_aabb(entry["root"], depsgraph)
            if aabb is None:
                continue
            if name not in objects_checked:
                objects_checked.append(name)

            aabb_min, aabb_max = aabb
            frame_aabbs.append((name, aabb_min, aabb_max))

            # 1. Camera frustum / subject framing
            f_issues, f_stats = check_framing_for_asset(scene, eval_cam, name, aabb_min, aabb_max, fr, thresholds=thresholds)
            issues.extend(f_issues)
            vc = f_stats["visible_corners"]
            cov = f_stats["coverage_ratio"]
            min_visible_corners = vc if min_visible_corners is None else min(min_visible_corners, vc)
            min_coverage_ratio = cov if min_coverage_ratio is None else min(min_coverage_ratio, cov)
            max_coverage_ratio = cov if max_coverage_ratio is None else max(max_coverage_ratio, cov)
            any_behind_camera = any_behind_camera or f_stats["behind_camera"]
            any_out_of_frame = any_out_of_frame or f_stats["out_of_frame"]
            any_near_far_clipped = any_near_far_clipped or f_stats["near_far_clipped"]

            # 2. Ground / floor contact
            if ground_enabled:
                check_floating = spec.get("ground_contact", True) is not False
                g_issues, clearance = check_ground_contact(
                    name, aabb_min, ground_z, fr, thresholds=thresholds, check_floating=check_floating
                )
                issues.extend(g_issues)
                min_clearance = clearance if min_clearance is None else min(min_clearance, clearance)
                max_clearance = clearance if max_clearance is None else max(max_clearance, clearance)
                if clearance < 0.0 and abs(clearance) > worst_penetration:
                    worst_penetration = abs(clearance)

        # 3. Pairwise AABB mesh overlap
        if len(frame_aabbs) >= 2:
            o_issues, o_stats = check_aabb_overlaps(frame_aabbs, fr, thresholds=thresholds)
            issues.extend(o_issues)
            total_pairs_checked += o_stats["pairs_checked"]
            total_overlap_count += o_stats["overlap_count"]
            if o_stats["max_penetration_m"] > max_overlap_pen:
                max_overlap_pen = o_stats["max_penetration_m"]

    # 4. Camera motion discontinuity check across dense frames (when >= 2 frames & >= 2 samples)
    camera_samples = []
    if len(sampled_frames) >= 2 and frame_end > frame_start:
        total_span = frame_end - frame_start + 1
        if total_span <= 300:
            cam_frames = list(range(frame_start, frame_end + 1))
        else:
            cam_frames = sorted(set(compute_sampled_frames(frame_start, frame_end, 300) + sampled_frames))
        for fr in cam_frames:
            scene.frame_set(fr)
            depsgraph = bpy.context.evaluated_depsgraph_get() if hasattr(bpy.context, "evaluated_depsgraph_get") else None
            if depsgraph is not None and hasattr(depsgraph, "update"):
                depsgraph.update()
            eval_cam = cam_obj.evaluated_get(depsgraph) if (depsgraph is not None and hasattr(cam_obj, "evaluated_get")) else cam_obj
            mw = eval_cam.matrix_world
            pos = mw.translation
            quat = mw.to_quaternion().normalized()
            camera_samples.append((fr, (float(pos.x), float(pos.y), float(pos.z)), (float(quat.w), float(quat.x), float(quat.y), float(quat.z))))

    cam_issues, cam_stats = check_camera_motion(camera_samples, fps, thresholds=thresholds)
    issues.extend(cam_issues)

    # Tag every issue with shot id
    for issue in issues:
        issue["shot"] = shot_id

    error_count = sum(1 for it in issues if it.get("severity") == "error")
    warning_count = sum(1 for it in issues if it.get("severity") == "warning")
    elapsed_ms = int(round((time.perf_counter() - t0) * 1000.0))

    return {
        "ok": error_count == 0,
        "shot": shot_id,
        "issues": issues,
        "summary": {
            "error_count": error_count,
            "warning_count": warning_count,
            "issue_count": len(issues),
        },
        "metrics": {
            "shot": shot_id,
            "ok": error_count == 0,
            "elapsed_ms": elapsed_ms,
            "total_frames": int(frame_end - frame_start + 1),
            "fps": int(fps),
            "sampled_frames": sampled_frames,
            "ground_enabled": bool(ground_enabled),
            "ground_z": round(float(ground_z), 4),
            "objects_checked": objects_checked,
            "framing": {
                "min_visible_corners": 0 if min_visible_corners is None else int(min_visible_corners),
                "min_coverage_ratio": 0.0 if min_coverage_ratio is None else round(float(min_coverage_ratio), 6),
                "max_coverage_ratio": 0.0 if max_coverage_ratio is None else round(float(max_coverage_ratio), 6),
                "any_behind_camera": bool(any_behind_camera),
                "any_out_of_frame": bool(any_out_of_frame),
                "any_near_far_clipped": bool(any_near_far_clipped),
            },
            "ground_contact": {
                "min_clearance_m": None if min_clearance is None else round(float(min_clearance), 4),
                "max_clearance_m": None if max_clearance is None else round(float(max_clearance), 4),
                "worst_penetration_m": round(float(worst_penetration), 4),
            },
            "overlap": {
                "pairs_checked": int(total_pairs_checked),
                "overlap_count": int(total_overlap_count),
                "max_penetration_m": round(float(max_overlap_pen), 4),
            },
            "camera_motion": cam_stats,
        },
    }


def run_job(job_path, check_only_override=False):
    started_at = time.perf_counter()
    with open(job_path, "r", encoding="utf-8") as f:
        job = json.load(f)

    check_only = bool(check_only_override or job.get("check_only", False))
    scene = clear_scene()
    shot_id = str(job.get("shot_id") or "shot_01")
    width = int(job.get("width", 1280))
    height = int(job.get("height", 720))
    fps = int(job.get("fps", 24))
    duration = float(job.get("duration_seconds", 4.0))
    style = str(job.get("style", "clay")).strip().lower()
    environment = str(job.get("environment") or ("dark_lookdev" if style == "lookdev" else "default")).strip().lower()
    frames_dir = job.get("frames_dir")
    if not check_only:
        if not frames_dir:
            raise RuntimeError("Missing 'frames_dir' in previz job spec")
        os.makedirs(frames_dir, exist_ok=True)

    raw_total_frames = job.get("total_frames")
    if raw_total_frames is not None:
        total_frames = max(2, int(raw_total_frames))
    else:
        total_frames = max(2, int(math.floor(duration * fps + 0.5)))
    frame_start = 1
    frame_end = total_frames

    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.fps = fps
    scene.frame_start = frame_start
    scene.frame_end = frame_end

    ground_obj = add_ground_plane(job, style, environment=environment)

    clay_palette = [
        (0.76, 0.73, 0.69, 1.0),
        (0.66, 0.70, 0.74, 1.0),
        (0.78, 0.69, 0.60, 1.0),
        (0.64, 0.72, 0.65, 1.0),
    ]
    wire_mat = None if check_only else make_matte_material("PrevizWireEdge", (0.95, 0.68, 0.22, 1.0), roughness=0.4)

    assets = job.get("assets") or []
    if len(assets) == 0:
        assets = [{"primitive": "cube", "name": "DefaultBlock", "pos": [0, 0, 0.5], "scale": 1.0}]

    staged_assets = []
    for idx, asset in enumerate(assets):
        name = str(asset.get("name") or f"Asset_{idx + 1}")
        is_imported = bool(asset.get("path"))
        if is_imported:
            root = import_external_mesh(asset["path"], name=name)
        else:
            prim = asset.get("primitive") or "cube"
            root = spawn_primitive(prim, name=name)

        root.location = to_vec3(asset.get("pos"), (0.0, 0.0, 0.0))
        root.rotation_euler = to_rot_rad(asset.get("rot"), (0.0, 0.0, 0.0))
        root.scale = to_scale3(asset.get("scale"), (1.0, 1.0, 1.0))

        if not check_only:
            # Apply declarative PBR materials, color, or legacy clay/wireframe look
            material_spec = asset.get("material")
            part_materials = asset.get("part_materials")
            custom_color = asset.get("color")

            if material_spec is not None:
                apply_material_to_hierarchy(root, make_pbr_material(f"{name}_PBRMat", material_spec))
            elif isinstance(custom_color, (list, tuple)) and len(custom_color) >= 3:
                rgba = parse_rgba(custom_color)
                apply_material_to_hierarchy(root, make_matte_material(f"{name}_Mat", rgba))
            elif style == "lookdev":
                # In lookdev mode, preserve imported materials unless mesh has none or keep_materials is explicitly False
                if not is_imported or asset.get("keep_materials") is False:
                    apply_material_to_hierarchy(root, make_pbr_material(f"{name}_LookdevMat", "matte"))
                else:
                    default_ld = make_pbr_material(f"{name}_LookdevFallback", "matte")
                    for obj in [root] + list(root.children_recursive):
                        if obj.type == "MESH" and len(obj.data.materials) == 0:
                            obj.data.materials.append(default_ld)
            elif style == "clay" or not asset.get("keep_materials", False):
                rgba = clay_palette[idx % len(clay_palette)] if style != "wireframe" else (0.18, 0.19, 0.21, 1.0)
                apply_material_to_hierarchy(root, make_matte_material(f"{name}_ClayMat", rgba))

            if isinstance(part_materials, dict) and part_materials:
                apply_part_materials(root, name, part_materials)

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

        if asset.get("part_in"):
            apply_part_in_reveals(root, asset.get("part_in"), frame_start, frame_end)

        if not check_only and asset.get("build_z"):
            apply_build_z_reveal(root, name, asset.get("build_z"), frame_start, frame_end)

        staged_assets.append({"name": name, "root": root, "spec": asset})

    cam_obj, target_obj = setup_camera_rig(scene, job.get("camera") or {}, frame_start, frame_end)

    if check_only:
        report = run_scene_check(
            scene,
            cam_obj,
            staged_assets,
            job,
            frame_start,
            frame_end,
            fps,
            ground_obj=ground_obj,
            started_at=started_at,
        )
        report_path = job.get("check_report_path")
        if report_path:
            out_dir = os.path.dirname(report_path)
            if out_dir:
                os.makedirs(out_dir, exist_ok=True)
            tmp_report = f"{report_path}.tmp.{os.getpid()}"
            with open(tmp_report, "w", encoding="utf-8") as rf:
                json.dump(report, rf, indent=2)
            os.replace(tmp_report, report_path)
        print(json.dumps(report), flush=True)
        return report

    engine_used, device_backend, gpu_active = configure_render_engine(scene, style, job)

    # Determine target 0-based frame indices
    still_frame = job.get("still_frame")
    frame_slice = job.get("frame_slice")
    resume = bool(job.get("resume", False))

    if still_frame is not None:
        idx = max(0, min(total_frames - 1, int(still_frame)))
        render_indices = [idx]
    elif isinstance(frame_slice, (list, tuple)) and len(frame_slice) == 2:
        s_idx = max(0, int(frame_slice[0]))
        e_idx = min(total_frames, int(frame_slice[1]))
        render_indices = list(range(s_idx, e_idx))
    else:
        render_indices = list(range(total_frames))

    denoise = bool(job.get("denoise", style == "lookdev"))
    rendered_count = 0
    skipped_count = 0
    seed = int(job.get("seed", 7))

    for idx in render_indices:
        fr = frame_start + idx
        out_png = os.path.join(frames_dir, f"frame_{fr:04d}.png")
        if resume and os.path.exists(out_png) and os.path.getsize(out_png) > 0:
            skipped_count += 1
            print(f"[previz] {shot_id} frame {idx + 1}/{total_frames} (resumed/skipped)", flush=True)
            continue

        tmp_png = os.path.join(frames_dir, f".tmp_frame_{fr:04d}_{os.getpid()}.png")
        scene.frame_set(fr)
        scene.render.filepath = tmp_png
        print(f"[previz] {shot_id} frame {idx + 1}/{total_frames}", flush=True)
        try:
            try:
                bpy.ops.render.render(write_still=True)
            except Exception as exc:
                if rendered_count == 0 and engine_used == "BLENDER_WORKBENCH":
                    print(f"[previz] Workbench render failed ({exc}), falling back to Cycles CPU clay...", file=sys.stderr, flush=True)
                    fallback_to_cycles_clay(scene, seed=seed)
                    engine_used = "CYCLES"
                    device_backend = "CPU"
                    gpu_active = False
                    bpy.ops.render.render(write_still=True)
                elif engine_used == "CYCLES" and gpu_active:
                    print(f"[previz] Cycles GPU ({device_backend}) render failed ({exc}), falling back to Cycles CPU...", file=sys.stderr, flush=True)
                    reset_cycles_to_cpu(scene)
                    configure_cycles_denoising(scene, denoise=denoise, gpu_active=False)
                    device_backend = "CPU"
                    gpu_active = False
                    bpy.ops.render.render(write_still=True)
                else:
                    raise
            if not os.path.exists(tmp_png) or os.path.getsize(tmp_png) == 0:
                raise RuntimeError(f"Blender render produced missing or empty frame: {tmp_png}")
            os.replace(tmp_png, out_png)
        finally:
            if os.path.exists(tmp_png):
                try:
                    os.unlink(tmp_png)
                except OSError:
                    pass
        rendered_count += 1

    first_frame = os.path.join(frames_dir, f"frame_{frame_start:04d}.png")
    last_frame = os.path.join(frames_dir, f"frame_{frame_end:04d}.png")

    if job.get("export_keyframes") and still_frame is None and frame_slice is None:
        start_kf = job.get("start_keyframe_path")
        end_kf = job.get("end_keyframe_path")
        if start_kf and os.path.exists(first_frame):
            os.makedirs(os.path.dirname(start_kf), exist_ok=True)
            shutil.copy2(first_frame, start_kf)
        if end_kf and os.path.exists(last_frame):
            os.makedirs(os.path.dirname(end_kf), exist_ok=True)
            shutil.copy2(last_frame, end_kf)

    if job.get("export_depth") and job.get("depth_frames_dir") and still_frame is None and frame_slice is None:
        render_depth_pass(scene, cam_obj, target_obj, job["depth_frames_dir"])

    print(
        json.dumps(
            {
                "ok": True,
                "frames": len(render_indices),
                "total_frames": total_frames,
                "rendered_frames": rendered_count,
                "skipped_frames": skipped_count,
                "width": width,
                "height": height,
                "fps": fps,
                "style": style,
                "environment": environment,
                "engine": scene.render.engine,
                "device_backend": device_backend,
                "gpu_active": gpu_active,
                "denoise": bool(job.get("denoise", style == "lookdev")),
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    _job_path, _cli_check = parse_cli_args()
    run_job(_job_path, check_only_override=_cli_check)
