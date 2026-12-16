#!/usr/bin/env python3
"""Validate Unraid CA templates, TrueNAS SCALE catalog & custom YAMLs,
Docker Compose files, Synology Compose, and NAS install documentation.

Run with python3 scripts/test-nas-packaging.py.
"""
from datetime import date
import json
from pathlib import Path
import re
import subprocess
import unittest
import xml.etree.ElementTree as ET
import yaml

ROOT = Path(__file__).resolve().parents[1]

EXPECTED_IMAGE = "ghcr.io/porticomediaserver/portico-server:latest"
RAW_MAIN_PREFIX = "https://raw.githubusercontent.com/PorticoMediaServer/portico/main/"

VALID_UNRAID_CATEGORIES = {
    "Backup:",
    "Cloud:",
    "Downloaders:",
    "GameServers",
    "HomeAutomation:",
    "MediaApp:Video",
    "MediaApp:Music",
    "MediaApp:Books",
    "MediaApp:Photos",
    "MediaApp:Other",
    "MediaServer:Video",
    "MediaServer:Music",
    "MediaServer:Books",
    "MediaServer:Photos",
    "MediaServer:Other",
    "Network:Web",
    "Network:Proxy",
    "Network:Other",
    "Other:",
    "Productivity:",
    "Tools:",
    "Tools:System",
    "Tools:Utilities",
}

TRUENAS_VAR_RE = re.compile(r"^[a-z0-9_]+$")
TRUENAS_VAR_EXCEPTIONS = {"TZ"}


def compose_service(path: Path) -> dict:
    result = subprocess.run(
        [
            "docker",
            "compose",
            "--project-name",
            "portico-nas-packaging-test",
            "-f",
            str(path),
            "config",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    return json.loads(result.stdout)["services"]["portico"]


def find_question(questions: list[dict], variable: str) -> dict | None:
    return next((q for q in questions if q.get("variable") == variable), None)


def iter_all_questions(questions: list[dict]):
    for q in questions:
        yield q
        schema = q.get("schema", {})
        if schema.get("type") == "dict":
            yield from iter_all_questions(schema.get("attrs", []))
        elif schema.get("type") == "list":
            yield from iter_all_questions(schema.get("items", []))


class UnraidPackagingTests(unittest.TestCase):
    def test_unraid_templates_meet_ca_requirements(self):
        xml_files = sorted((ROOT / "packaging/unraid").glob("*.xml"))
        self.assertEqual([p.name for p in xml_files], ["portico-nvidia.xml", "portico.xml"])
        self.assertTrue((ROOT / "website/public/icon-512.png").is_file())
        self.assertTrue((ROOT / "packaging/unraid/PUBLISHING.md").is_file())

        required_tags = [
            "Name",
            "Repository",
            "Registry",
            "Network",
            "Shell",
            "Privileged",
            "Support",
            "Project",
            "ReadMe",
            "Overview",
            "Category",
            "WebUI",
            "TemplateURL",
            "Icon",
            "ExtraParams",
            "Date",
        ]

        for path in xml_files:
            with self.subTest(template=path.name):
                root = ET.parse(path).getroot()
                self.assertEqual(root.tag, "Container")
                self.assertEqual(root.get("version"), "2")

                for tag in required_tags:
                    value = (root.findtext(tag) or "").strip()
                    self.assertTrue(value, f"{path.name} missing required CA tag <{tag}>")

                self.assertEqual(root.findtext("Repository"), EXPECTED_IMAGE)
                self.assertEqual(root.findtext("Privileged"), "false")
                self.assertEqual(root.findtext("WebUI"), "http://[IP]:[PORT:32500]/")
                self.assertIn(root.findtext("Shell"), ("bash", "sh"))

                icon = root.findtext("Icon") or ""
                self.assertTrue(icon.startswith("https://") and icon.endswith(".png"), icon)

                expected_tpl_url = f"{RAW_MAIN_PREFIX}packaging/unraid/{path.name}"
                self.assertEqual(root.findtext("TemplateURL"), expected_tpl_url)
                self.assertTrue((root.findtext("ReadMe") or "").startswith("https://"))
                self.assertTrue((root.findtext("Support") or "").startswith("https://"))
                self.assertTrue((root.findtext("Project") or "").startswith("https://"))

                # Valid ISO date YYYY-MM-DD
                raw_date = (root.findtext("Date") or "").strip()
                self.assertRegex(raw_date, r"^\d{4}-\d{2}-\d{2}$")
                date.fromisoformat(raw_date)

                # Valid CA categories
                categories = (root.findtext("Category") or "").split()
                self.assertTrue(categories)
                for cat in categories:
                    self.assertIn(cat, VALID_UNRAID_CATEGORIES, f"Invalid CA category: {cat}")

                extra_params = root.findtext("ExtraParams") or ""
                self.assertIn("--stop-timeout 45", extra_params)

                configs = {c.get("Target"): c for c in root.findall("Config")}
                for target in ("32500", "/config", "/transcode", "/media", "PUID", "PGID", "UMASK", "TZ", "PORTICO_PLATFORM"):
                    self.assertIn(target, configs, f"{path.name} missing <Config Target='{target}'>")

                self.assertEqual(configs["32500"].get("Type"), "Port")
                self.assertEqual(configs["32500"].get("Mode"), "tcp")
                self.assertEqual(configs["/config"].get("Type"), "Path")
                self.assertEqual(configs["/config"].get("Mode"), "rw")
                self.assertEqual(configs["/config"].get("Required"), "true")
                self.assertEqual(configs["/transcode"].get("Type"), "Path")
                self.assertEqual(configs["/transcode"].get("Mode"), "rw")
                self.assertTrue((configs["/transcode"].text or "").startswith("/mnt/cache/"))
                self.assertEqual(configs["/media"].get("Type"), "Path")
                self.assertEqual(configs["/media"].get("Mode"), "ro")
                self.assertEqual(configs["PUID"].text, "99")
                self.assertEqual(configs["PGID"].text, "100")
                self.assertEqual(configs["UMASK"].text, "0077")
                self.assertEqual(configs["PORTICO_PLATFORM"].text, "unraid")

                if path.name == "portico.xml":
                    self.assertIn("/dev/dri", configs)
                    self.assertEqual(configs["/dev/dri"].get("Type"), "Device")
                elif path.name == "portico-nvidia.xml":
                    self.assertIn("--runtime=nvidia", extra_params)
                    self.assertIn("NVIDIA_VISIBLE_DEVICES", configs)
                    self.assertEqual(configs["NVIDIA_DRIVER_CAPABILITIES"].text, "compute,video,utility")


class ComposeAndNasYamlTests(unittest.TestCase):
    def assert_common_compose(self, path: Path, service: dict, expected_platform: str | None = None):
        self.assertEqual(service["image"], EXPECTED_IMAGE)
        self.assertEqual(service["restart"], "unless-stopped")
        self.assertIn(service.get("stop_grace_period"), ("45s", 45_000_000_000))
        self.assertFalse(service.get("privileged", False))
        self.assertNotIn("tmpfs", service)

        env = service.get("environment", {})
        self.assertEqual(env.get("UMASK"), "0077")
        self.assertIn("PUID", env)
        self.assertIn("PGID", env)
        self.assertIn("TZ", env)
        if expected_platform is not None:
            self.assertEqual(env.get("PORTICO_PLATFORM"), expected_platform)

        ports = service.get("ports", [])
        self.assertTrue(any(p.get("target") == 32500 for p in ports), f"{path.name} missing port 32500")

        volumes = {v["target"]: v for v in service["volumes"]}
        self.assertEqual(volumes["/config"]["type"], "bind")
        self.assertFalse(volumes["/config"].get("read_only", False))
        self.assertEqual(volumes["/transcode"]["type"], "bind")
        self.assertFalse(volumes["/transcode"].get("read_only", False))
        self.assertEqual(volumes["/media"]["type"], "bind")
        self.assertTrue(volumes["/media"].get("read_only", False))

    def test_docker_compose_examples(self):
        files = sorted((ROOT / "packaging/compose").glob("*.yaml"))
        self.assertEqual([p.name for p in files], ["compose.yaml", "intel-amd.yaml", "nvidia.yaml"])
        for path in files:
            with self.subTest(file=path.name):
                raw = yaml.safe_load(path.read_text())
                self.assertIn("portico", raw["services"])
                service = compose_service(path)
                self.assert_common_compose(path, service)
                if path.name == "intel-amd.yaml":
                    devices = service.get("devices", [])
                    self.assertTrue(any(d.get("target") == "/dev/dri" for d in devices))
                elif path.name == "nvidia.yaml":
                    self.assertEqual(service["environment"].get("NVIDIA_DRIVER_CAPABILITIES"), "compute,video,utility")
                    self.assertIn("NVIDIA_VISIBLE_DEVICES", service["environment"])
                    self.assertTrue(service.get("gpus") or service.get("deploy"))

    def test_truenas_custom_app_yamls(self):
        files = sorted((ROOT / "packaging/truenas").glob("*.yaml"))
        self.assertEqual(
            [p.name for p in files],
            ["compose-intel-amd.yaml", "compose-nvidia.yaml", "compose.yaml"],
        )
        for path in files:
            with self.subTest(file=path.name):
                raw = yaml.safe_load(path.read_text())
                self.assertIn("portico", raw["services"])
                service = compose_service(path)
                self.assert_common_compose(path, service, expected_platform="truenas")
                self.assertEqual(service["environment"].get("PUID"), "568")
                self.assertEqual(service["environment"].get("PGID"), "568")
                if path.name == "compose-intel-amd.yaml":
                    devices = service.get("devices", [])
                    self.assertTrue(any(d.get("target") == "/dev/dri" for d in devices))
                elif path.name == "compose-nvidia.yaml":
                    self.assertEqual(service["environment"].get("NVIDIA_DRIVER_CAPABILITIES"), "compute,video,utility")
                    reservations = service["deploy"]["resources"]["reservations"]["devices"]
                    self.assertTrue(
                        any(d.get("driver") == "nvidia" and "gpu" in d.get("capabilities", []) for d in reservations)
                    )

    def test_synology_compose(self):
        path = ROOT / "packaging/synology/compose.yaml"
        raw = yaml.safe_load(path.read_text())
        self.assertIn("portico", raw["services"])
        service = compose_service(path)
        self.assert_common_compose(path, service, expected_platform="synology")
        devices = service.get("devices", [])
        self.assertTrue(any(d.get("target") == "/dev/dri" for d in devices))


class TrueNASCatalogTests(unittest.TestCase):
    def setUp(self):
        self.app_dir = ROOT / "packaging/truenas/truenas-apps"

    def test_catalog_structure_and_metadata(self):
        self.assertTrue((ROOT / "packaging/truenas/PUBLISHING.md").is_file())
        for rel in (
            "app.yaml",
            "item.yaml",
            "ix_values.yaml",
            "questions.yaml",
            "README.md",
            "templates/docker-compose.yaml",
            "templates/test_values/basic-values.yaml",
            "templates/test_values/gpu-hostnet-values.yaml",
        ):
            self.assertTrue((self.app_dir / rel).is_file(), f"Missing TrueNAS catalog file: {rel}")

        app = yaml.safe_load((self.app_dir / "app.yaml").read_text())
        item = yaml.safe_load((self.app_dir / "item.yaml").read_text())
        ix_values = yaml.safe_load((self.app_dir / "ix_values.yaml").read_text())

        self.assertEqual(app["name"], "portico")
        self.assertEqual(app["title"], "Portico")
        self.assertEqual(app["train"], "community")
        self.assertEqual(app["categories"], ["media"])
        self.assertRegex(str(app["version"]), r"^\d+\.\d+\.\d+$")
        self.assertRegex(str(app["lib_version"]), r"^2\.\d+\.\d+$")
        self.assertRegex(str(app["lib_version_hash"]), r"^[0-9a-f]{64}$")
        self.assertEqual(app["capabilities"], [])
        self.assertTrue(app["icon"].startswith("https://media.sys.truenas.net/apps/portico/icons/"))
        self.assertIn("https://apps.truenas.com/catalog/portico_community/", app["sources"])
        self.assertEqual(
            app["maintainers"],
            [{"email": "dev@truenas.com", "name": "truenas", "url": "https://www.truenas.com/"}],
        )
        self.assertEqual(app["run_as_context"][0]["uid"], 568)
        self.assertEqual(app["run_as_context"][0]["gid"], 568)
        self.assertTrue(any(r["key"] == "host_network" for r in app["risks"]))

        # item.yaml must mirror app.yaml
        self.assertEqual(item["categories"], app["categories"])
        self.assertEqual(item["icon_url"], app["icon"])
        self.assertEqual(item["screenshots"], app["screenshots"])
        self.assertEqual(item["tags"], app["keywords"])

        # ix_values.yaml
        self.assertEqual(ix_values["images"]["image"]["repository"], "ghcr.io/porticomediaserver/portico-server")
        self.assertEqual(ix_values["images"]["image"]["tag"].split("@")[0], str(app["app_version"]))
        self.assertIn("container_utils_image", ix_values["images"])
        self.assertEqual(ix_values["consts"]["portico_container_name"], "portico")
        self.assertEqual(ix_values["consts"]["internal_web_port"], 32500)

    def test_questions_schema_and_naming(self):
        data = yaml.safe_load((self.app_dir / "questions.yaml").read_text())
        questions = data["questions"]

        for q in iter_all_questions(questions):
            var = q["variable"]
            self.assertTrue(
                var in TRUENAS_VAR_EXCEPTIONS or TRUENAS_VAR_RE.match(var),
                f"Invalid TrueNAS variable name: {var}",
            )
            if q["schema"].get("type") == "list":
                self.assertNotIn("min_length", q["schema"])

        tz = find_question(questions, "TZ")
        self.assertIsNotNone(tz)
        self.assertEqual(tz["schema"]["$ref"], ["definitions/timezone"])

        run_as = find_question(questions, "run_as")["schema"]["attrs"]
        self.assertEqual(find_question(run_as, "user")["schema"]["default"], 568)
        self.assertEqual(find_question(run_as, "group")["schema"]["default"], 568)

        net_attrs = find_question(questions, "network")["schema"]["attrs"]
        web_port_attrs = find_question(net_attrs, "web_port")["schema"]["attrs"]
        self.assertEqual(find_question(web_port_attrs, "port_number")["schema"]["default"], 32500)

        # Container enums in network.networks and labels must match {"portico"}
        net_containers = find_question(
            find_question(net_attrs, "networks")["schema"]["items"][0]["schema"]["attrs"],
            "containers",
        )["schema"]["items"][0]["schema"]["attrs"]
        net_enum = {item["value"] for item in find_question(net_containers, "name")["schema"]["enum"]}
        self.assertEqual(net_enum, {"portico"})

        label_containers = find_question(
            find_question(questions, "labels")["schema"]["items"][0]["schema"]["attrs"],
            "containers",
        )["schema"]["items"][0]
        label_enum = {item["value"] for item in label_containers["schema"]["enum"]}
        self.assertEqual(label_enum, {"portico"})

        # Storage: config, transcode, additional_storage (read_only default True)
        storage_attrs = find_question(questions, "storage")["schema"]["attrs"]
        self.assertIsNotNone(find_question(storage_attrs, "config"))
        self.assertIsNotNone(find_question(storage_attrs, "transcode"))
        add_entry_attrs = find_question(storage_attrs, "additional_storage")["schema"]["items"][0]["schema"]["attrs"]
        self.assertTrue(find_question(add_entry_attrs, "read_only")["schema"]["default"])

        # GPU passthrough definition
        res_attrs = find_question(questions, "resources")["schema"]["attrs"]
        self.assertEqual(find_question(res_attrs, "gpus")["schema"]["$ref"], ["definitions/gpu_configuration"])

    def test_readme_template_and_test_values(self):
        readme = (self.app_dir / "README.md").read_text()
        self.assertTrue(readme.startswith("# Portico\n"))
        self.assertIn("<!-- x-readme:warnings:start -->", readme)
        self.assertIn("Host Networking", readme)
        self.assertIn("<!-- x-readme:warnings:end -->", readme)
        self.assertNotIn("\n## ", readme)
        self.assertNotIn("```", readme)

        template = (self.app_dir / "templates/docker-compose.yaml").read_text()
        for expected in (
            "ix_lib.base.render.Render(values)",
            "set_user(values.run_as.user, values.run_as.group)",
            "set_grace_period(45)",
            "/usr/local/bin/portico-server",
            "--health-check",
            '"UMASK", "0077"',
            '"PORTICO_PLATFORM", "truenas"',
            'add_storage("/config"',
            'add_storage("/transcode"',
            'declare_risk("host_network")',
            "tpl.render() | tojson",
        ):
            self.assertIn(expected, template)

        try:
            import jinja2
        except ImportError:
            pass
        else:
            env = jinja2.Environment(extensions=["jinja2.ext.do"])
            env.parse(template)

        for path in sorted((self.app_dir / "templates/test_values").glob("*.yaml")):
            with self.subTest(values=path.name):
                vals = yaml.safe_load(path.read_text())
                for key in ("resources", "TZ", "run_as", "network", "storage", "ix_volumes"):
                    self.assertIn(key, vals)


class DocsConsistencyTests(unittest.TestCase):
    def test_installing_md_and_website_draft(self):
        installing = (ROOT / "INSTALLING.md").read_text()
        for heading in ("## Docker", "## TrueNAS SCALE", "## Unraid", "## Synology"):
            self.assertIn(heading, installing)
        for ref in (
            "packaging/compose/compose.yaml",
            "packaging/compose/intel-amd.yaml",
            "packaging/compose/nvidia.yaml",
            "packaging/truenas/compose.yaml",
            "packaging/truenas/compose-intel-amd.yaml",
            "packaging/truenas/compose-nvidia.yaml",
            "packaging/truenas/truenas-apps/",
            "packaging/unraid/portico.xml",
            "packaging/unraid/portico-nvidia.xml",
            "packaging/synology/compose.yaml",
        ):
            self.assertIn(ref, installing)
            self.assertTrue((ROOT / ref).exists(), f"Referenced path missing: {ref}")

        draft = (ROOT / "packaging/DOCKER-WEBSITE-GUIDE.md").read_text()
        for term in ("Docker", "TrueNAS SCALE", "Unraid", "Synology", "32500", "/config", "/transcode"):
            self.assertIn(term, draft)


if __name__ == "__main__":
    unittest.main()
