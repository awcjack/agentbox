"""Unprivileged broker tests; model kernel cgroup files in a temporary tree."""
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


script = sys.argv.pop(1) if len(sys.argv) > 1 else Path(__file__).parents[1] / 'scripts/pi-resources.py'
spec = importlib.util.spec_from_file_location('broker', script)
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)


class Resources(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.main = self.root / 'main'
        self.id = '11111111-2222-4333-8444-555555555555'
        self.group = self.root / ('pi-' + self.id)
        self.preset = {'memoryMax': 12884901888, 'memoryHigh': 8589934592, 'cpuLimit': 2, 'cargoJobs': 2}
        self.request = dict(action='join', group=self.id, pid=51, name='rust', preset=self.preset)
        (self.root / 'cgroup.procs').write_text('1\n25\n51\n52\n')
        (self.root / 'cgroup.subtree_control').touch()
        fake = patch.object(broker, 'write', self.kernel_write)
        fake.start()
        self.addCleanup(fake.stop)

    def kernel_write(self, file, value):
        if file.name == 'cgroup.procs':
            group = file.parent
            source = self.root if group == self.main else self.main
            if source == self.main:
                # Limits must already exist before a launcher can run here.
                self.assertEqual((group / 'memory.max').read_text(), '12884901888')
                self.assertEqual((group / 'memory.high').read_text(), '8589934592')
                self.assertEqual((group / 'cpu.max').read_text(), '200000 100000')
                (group / 'memory.current').write_text('100')
                (group / 'memory.events').write_text('oom 3\noom_kill 2\n')
            remaining = broker.members(source)
            remaining.remove(value)
            (source / file.name).write_text(''.join(f'{n}\n' for n in remaining))
            with file.open('a') as procs:
                procs.write(f'{value}\n')
        elif file.name == 'cgroup.subtree_control':
            self.assertFalse(broker.members(self.root))
            file.write_text(value.replace('+', ''))
        else:
            file.write_text(str(value))

    def call(self, **changes):
        return broker.handle(self.root, self.request | changes, {'rust': self.preset})

    def test_launch_and_live_changes(self):
        self.assertEqual(self.call(), {'currentBytes': 100, 'peakBytes': None, 'oomKills': 2})
        self.assertEqual(broker.members(self.main), {1, 25, 52})
        self.assertEqual(broker.members(self.group), {51})
        (self.group / 'memory.peak').write_text('500')
        self.assertEqual(self.call(action='read')['peakBytes'], 500)
        self.call(action='set', name=None, preset=None)
        self.assertEqual((self.group / 'memory.max').read_text(), 'max')
        self.assertEqual((self.group / 'memory.high').read_text(), 'max')
        self.assertEqual((self.group / 'cpu.max').read_text(), 'max 100000')
        self.call(action='release')
        self.assertEqual(broker.members(self.group), {51})
        self.call(pid=52, group=self.id.replace('1', 'a'))
        self.assertEqual(broker.members(self.main), {1, 25})

    def test_only_direct_launcher_children_and_container_pids(self):
        peer = self.root / '4000'
        task = peer / 'task/4000'
        task.mkdir(parents=True)
        (task / 'children').write_text('4999 5000 ')
        child = self.root / '5000'
        child.mkdir()
        status = child / 'status'
        status.write_text('PPid:\t4000\nNSpid:\t5000\t51\n')
        self.assertTrue(broker.launcher_child(peer, 51))
        self.assertFalse(broker.launcher_child(peer, 5000))
        status.write_text('PPid:\t4001\nNSpid:\t5000\t51\n')
        self.assertFalse(broker.launcher_child(peer, 51))

    def test_only_dedicated_docker_scope_and_main_leaf(self):
        root = '0::/system.slice/system-agentbox.slice/docker-' + 'a' * 64 + '.scope'
        for suffix in ['', '/main']:
            self.assertTrue(broker.SCOPE.fullmatch(root + suffix))
        for path in [root + '/pi-' + self.id, root + '/../', root.replace('system-agentbox.slice/', '')]:
            self.assertFalse(broker.SCOPE.fullmatch(path))

    def test_rejects_bad_paths_policy_and_foreign_pids(self):
        for changes in [dict(group='../main'), dict(name='new'), dict(action='other'),
                        dict(preset={'memoryMax': 'max'}), dict(pid=1), dict(pid=9999)]:
            with self.assertRaises((KeyError, ValueError)):
                self.call(**changes)
        self.assertFalse(self.group.exists())
        self.call()
        with self.assertRaises(ValueError):
            self.call(group=self.id.replace('1', 'a'))


if __name__ == '__main__':
    unittest.main()
