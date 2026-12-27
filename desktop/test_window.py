"""Integration checks against the real native UI and isolated APP process."""

import os

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
import json
import base64
import io
import math
import subprocess
import sys
import wave
from array import array
from pathlib import Path
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from PySide6.QtWidgets import QApplication
from PySide6.QtCore import QProcess
from main import Window, ROOT, lock_profile, parse_args, profile_directory

APP = QApplication.instance() or QApplication([])
ARTIFACTS = ROOT / 'build/desktop-artifacts'


def until(predicate, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        APP.processEvents()
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError('Desktop operation timed out')


def pump(seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        APP.processEvents()
        time.sleep(0.01)


class WindowTests(unittest.TestCase):
    def test_profile_lock_excludes_another_process_and_recovers_after_crash(self):
        # Deliberate process exit skips the normal QLockFile destructor.
        probe = """from main import lock_profile
from pathlib import Path
from PySide6.QtCore import QCoreApplication
import os, sys
app = QCoreApplication([])
try:
    lock = lock_profile(Path(sys.argv[1]))
except RuntimeError:
    sys.exit(3)
os._exit(0)
"""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / 'p4').mkdir()
            state = profile_directory(root, 'osptek-p4')
            self.assertEqual(state, root / 'p4')
            command = [sys.executable, '-B', '-c', probe, str(state)]
            lock = lock_profile(state)
            try:
                self.assertEqual(subprocess.run(command, cwd=ROOT / 'desktop', timeout=15).returncode, 3)
            finally:
                lock.unlock()
            self.assertEqual(subprocess.run(command, cwd=ROOT / 'desktop', timeout=15).returncode, 0)
            self.assertTrue((state / '.aster-desktop.lock').exists())
            lock_profile(state).unlock()

    def test_windows_hold_profiles_until_workers_stop_and_failed_switch_keeps_owner(self):
        # Use the real Qt windows and Node bridge, with a silent process in
        # place of the compiled renderer. Every profile is temporary.
        def core(window, width, height, state):
            proc = QProcess(window)
            proc.start(sys.executable, ['-B', '-c', 'import sys; sys.stdin.buffer.read()'])
            self.assertTrue(proc.waitForStarted(5000))
            return proc

        with tempfile.TemporaryDirectory() as folder, \
                patch.object(Window, 'spawn_core', core), patch('main.QMediaDevices') as media, \
                patch('main.distribution', return_value=({}, ROOT / 'src/isrg-root-x1.pem')):
            media.defaultAudioOutput.return_value.isNull.return_value = True

            def args(key):
                return parse_args(['--profile', key, '--state', folder, '--smoke'])

            # Run a synthetic WASM worker against this isolated profile. No
            # application package, device or external service is required.
            state = profile_directory(Path(folder).resolve(), 'osptek-p4')
            subprocess.run([os.environ.get('ASTER_SIM_NODE', 'node'), '-e', """
                const { DesktopCatalog } = require('./src/desktop-catalog');
                const { wasmFixture } = require('./test/fixtures');
                new DesktopCatalog(process.argv[1]).commit({
                    manifest: {id:'test.profile', name:'Profile', abi:{min:'5.0', target:'5.0.0'}},
                    wasm: wasmFixture(), assets: new Map()
                });
            """, str(state)], cwd=ROOT, check=True, timeout=15)
            a = Window(args('p4'))
            b = None
            try:
                until(lambda: a.catalog_generation >= 2 and a.catalog)
                a.start_app('test.profile')
                until(lambda: a.active is not None)
                save = state / 'test.profile' / 'data' / 'save'
                save.write_bytes(b'keep')
                original, lease, original_core = a.state(), a.profile_lock, a.core
                with self.assertRaisesRegex(RuntimeError, '其他窗口'):
                    Window(args('osptek-p4'))
                b = Window(args('lckfb'))
                until(lambda: b.catalog_generation >= 2)
                target = b.state()
                a.device.setCurrentIndex(a.device.findData('lckfb-s3'))
                a.apply_geometry()
                self.assertEqual(a.state(), original)
                self.assertIs(a.profile_lock, lease)
                self.assertIs(a.core, original_core)
                self.assertEqual(a.active['id'], 'test.profile')
                self.assertTrue(lease.isLocked() and b.profile_lock.isLocked())
                b.close()
                self.assertFalse(b.profile_lock.isLocked())

                # A bad candidate must not stop the current session, nor
                # accidentally release the current lock on a second attempt.
                with patch.object(Window, 'seed', side_effect=PermissionError('read-only card')):
                    a.apply_geometry()
                    self.assertTrue(lease.isLocked())
                    self.assertEqual(a.state(), original)
                    self.assertEqual(a.active['id'], 'test.profile')
                    lock_profile(target).unlock()
                registry = target / 'registry.json'
                registry.write_text('invalid', encoding='utf-8')
                a.apply_geometry()
                until(lambda: a._switch is None)
                self.assertEqual(a.state(), original)
                self.assertIs(a.core, original_core)
                self.assertEqual(a.active['id'], 'test.profile')
                self.assertTrue(lease.isLocked())
                lock_profile(target).unlock()
                registry.write_text('[]', encoding='utf-8')
                a.apply_geometry()
                self.assertTrue(lease.isLocked())
                with self.assertRaises(RuntimeError):
                    lock_profile(target)
                until(lambda: a._switch is None)
                self.assertEqual(a.state(), target)
                self.assertIsNone(a.active)
                self.assertEqual(save.read_bytes(), b'keep')
                self.assertFalse(lease.isLocked())
                self.assertTrue(a.profile_lock.isLocked())
                lock_profile(original).unlock()
                new_lease = a.profile_lock
                a.apply_geometry()
                until(lambda: a._switch is None)
                self.assertIs(a.profile_lock, new_lease)
                self.assertTrue(new_lease.isLocked())
                # Close with two locks held and an unacknowledged switch.
                a.device.setCurrentIndex(a.device.findData('osptek-p4'))
                a.apply_geometry()
                self.assertIsNotNone(a._switch)
                with self.assertRaises(RuntimeError):
                    lock_profile(original)
            finally:
                if b and b.profile_lock.isLocked():
                    b.close()
                a.close()
                APP.processEvents()
            lock_profile(target).unlock()
            lock_profile(original).unlock()

    def test_uninstall_requires_a_current_desktop_confirmation(self):
        sent, errors = [], []
        app = {'id': 'test.app', 'desktopGeneration': 'a' * 24}
        window = SimpleNamespace(catalog=[app], catalog_generation=12, active=None,
                                 import_busy=False, send_bridge=sent.append, error=errors.append)
        Window.request_app_action(window, 'test.app', 'uninstall')
        Window.request_app_action(window, '12\ttest.app', 'purge')
        self.assertEqual(sent, [
            {'type': 'uninstall', 'id': 'test.app', 'generation': 'a' * 24, 'purgeData': purge}
            for purge in (False, True)
        ])
        sent.clear()
        Window.request_app_action(window, '12\ttest.app', 'clear-data')
        self.assertEqual(sent.pop(), {'type': 'clear-data', 'id': 'test.app', 'generation': 'a' * 24})
        for action in ('clear-data', 'purge'):
            for value in ('test.app', '11\ttest.app', '12\ttest', '12\tTEST.APP'):
                Window.request_app_action(window, value, action)
            window.active = app
            Window.request_app_action(window, '12\ttest.app', action)
            window.active = None
            window.import_busy = True
            Window.request_app_action(window, '12\ttest.app', action)
            window.import_busy = False
        Window.request_app_action(window, '12\ttest.app', 'unknown')
        self.assertFalse(sent)
        self.assertEqual(len(errors), 13)

    def test_clear_data_event_preserves_catalog_and_reports_success(self):
        import struct
        sent, status = [], []
        event = b'clear-data\t7\ttest.app'
        blob = struct.pack('<III', 0x4D495341, 2, len(event)) + event
        app = {'id': 'test.app', 'desktopGeneration': 'b' * 24}
        window = SimpleNamespace(core_generation=5, active=None, import_busy=False,
                                 native_buffer=bytearray(), catalog=[app], catalog_generation=7,
                                 core=SimpleNamespace(readAllStandardOutput=lambda: blob),
                                 send_bridge=sent.append, status=SimpleNamespace(setText=status.append))
        window.request_app_action = lambda value, action: Window.request_app_action(window, value, action)
        Window.read_native(window, 4)
        self.assertFalse(sent)
        Window.read_native(window, 5)
        self.assertEqual(sent, [{'type': 'clear-data', 'id': 'test.app', 'generation': 'b' * 24}])
        Window.bridge_message(window, {'type': 'data-cleared', 'id': 'test.app'})
        self.assertEqual(window.catalog, [app])
        self.assertIn('应用已保留', status[-1])

    def test_physical_profile_names_and_legacy_aliases(self):
        from main import PROFILES

        self.assertEqual(parse_args(['--profile', 'p4']).profile, 'osptek-p4')
        self.assertEqual(parse_args(['--profile', 'lckfb']).profile, 'lckfb-s3')
        self.assertEqual(parse_args(['--profile', 'osptek-p4']).profile, 'osptek-p4')
        self.assertIn('鱼鹰光电', PROFILES['osptek-p4']['label'])
        self.assertEqual(PROFILES['osptek-p4']['board'], 'osptek-p4-st7102')

    def test_install_progress_result_and_failure_preserve_installed_app(self):
        with tempfile.TemporaryDirectory(
            prefix='install-window-test-', dir=ROOT / 'build'
        ) as folder:
            args = SimpleNamespace(
                profile='p4',
                width=None,
                height=None,
                state=folder,
                wsl='Ubuntu-22.04',
                smoke=True,
                seed_local=True,
                title='Install integration test',
            )
            window = Window(args)
            try:
                until(lambda: window.dependencies_ready())
                app = ROOT.parent / 'aster-apps/GoldMiner/dist/riscv/aster.goldminer.ast'
                resources = app.parent / 'resources'
                window.install_package(app, resources)
                self.assertTrue(window.import_busy)
                self.assertFalse(window.install_button.isEnabled())
                until(lambda: not window.import_busy)
                self.assertEqual(window.install_dialog.title.text(), '安装成功')
                self.assertEqual(window.install_dialog.bar.value(), 1000)
                self.assertFalse(window.install_dialog.open_button.isHidden())
                self.assertTrue(window.install_button.isEnabled())
                self.assertIsNone(window.active)
                ARTIFACTS.mkdir(parents=True, exist_ok=True)
                window.install_dialog.grab().save(str(ARTIFACTS / 'install-success.png'))
                index = (window.state() / 'registry.json').read_bytes()
                window.install_package(app, Path(folder) / 'missing-resources')
                until(lambda: not window.import_busy)
                self.assertEqual(window.install_dialog.title.text(), '安装失败')
                self.assertEqual((window.state() / 'registry.json').read_bytes(), index)
                window.install_dialog.close()
                window.start_app('aster.goldminer')
                until(lambda: window.active and window.active['id'] == 'aster.goldminer')
                pump(0.3)
                self.assertIsNotNone(window.active)
            finally:
                window.close()
                APP.processEvents()

    def test_command_line_project_autodetects_resources_and_launches_game(self):
        with tempfile.TemporaryDirectory(prefix='cli-window-test-', dir=ROOT / 'build') as folder:
            project = ROOT.parent / 'aster-apps/GoldMiner'
            args = parse_args(
                ['--profile', 'p4', '--app', str(project), '--state', folder, '--smoke']
            )
            self.assertEqual(Path(args.resources), project / 'dist/riscv/resources')
            window = Window(args)
            try:
                until(lambda: window.active and window.active['id'] == 'aster.goldminer')
                pump(0.4)
                self.assertFalse(window.import_busy)
                self.assertEqual(window.install_dialog.title.text(), '安装成功')
                self.assertFalse(window.install_dialog.isVisible())
                self.assertTrue((window.state() / 'registry.json').exists())
                self.assertIsNotNone(window.active)
                self.assertIn('安装成功', window.logs.toPlainText())
                self.assertEqual(window.screen.image.width(), 480)
            finally:
                window.close()
                APP.processEvents()

    def test_native_ui_app_profile_switch_and_video(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='window-test-', dir=ROOT / 'build') as folder:
            args = SimpleNamespace(
                profile='p4',
                width=None,
                height=None,
                state=folder,
                wsl='Ubuntu-22.04',
                smoke=True,
                seed_local=True,
                title='Integration test',
            )
            window = Window(args)
            try:
                until(lambda: window.dependencies_ready() and window.screen.image.width() == 480)
                pump(0.4)
                self.assertEqual(window.core.state(), QProcess.ProcessState.Running)
                self.assertTrue(window.save_screenshot(ARTIFACTS / 'p4-launcher.png'))
                app = ROOT.parent / 'aster-apps/TouchTest/dist/riscv/aster.touchtest.ast'
                window.send_bridge({'type': 'import', 'file': str(app)})
                until(lambda: any(a['id'] == 'aster.touchtest' for a in window.catalog))
                window.start_app('aster.touchtest')
                until(lambda: window.active and 'WASM' in window.status.text())
                pump(1)
                self.assertTrue(window.save_screenshot(ARTIFACTS / 'p4-touchtest.png'))
                # Binary RGB565 includes CR/LF/EOF bytes: the native process must remain alive.
                self.assertEqual(window.core.state(), QProcess.ProcessState.Running)
                window.touch(1, 120, 160, 4)
                pump(0.1)
                window.touch(3, 120, 160, 4)
                window.go_home()
                until(lambda: not window.active)
                pump(0.3)
                window.start_recording(str(ARTIFACTS / 'p4-system.mp4'))
                self.assertIsNotNone(window.encoder)
                window.native_command('N 1')
                pump(1.2)
                window.native_command('N -1')
                pump(1.2)
                window.stop_recording()
                until(lambda: window.muxer is None)
                self.assertGreater(window.record_frames, 30)
                self.assertGreater((ARTIFACTS / 'p4-system.mp4').stat().st_size, 1000)
                window.device.setCurrentIndex(1)
                window.apply_geometry()
                until(lambda: window.dependencies_ready() and window.screen.image.width() == 240)
                pump(0.4)
                self.assertEqual(window.profile_key, 'lckfb-s3')
                self.assertTrue(window.save_screenshot(ARTIFACTS / 'lckfb-launcher.png'))
                # A custom size retains this device's persistent card and installed APPs.
                window.width_box.setValue(320)
                window.height_box.setValue(480)
                window.apply_geometry()
                until(
                    lambda: window.screen.image.width() == 320
                    and window.screen.image.height() == 480
                )
                pump(0.4)
                self.assertTrue(window.save_screenshot(ARTIFACTS / 'custom-320x480.png'))
                errors = window.logs.toPlainText()
                self.assertNotIn('通信数据无效', errors)
                self.assertNotIn('系统界面进程已退出', errors)
                (ARTIFACTS / 'integration.log').write_text(errors, encoding='utf-8')
            finally:
                window.close()
                APP.processEvents()

    def test_recorded_music_and_effects_have_synchronized_aac_audio(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='audio-window-test-', dir=ROOT / 'build') as folder:
            args = SimpleNamespace(
                profile='p4',
                width=None,
                height=None,
                state=folder,
                wsl='Ubuntu-22.04',
                smoke=True,
                seed_local=True,
                title='Audio integration test',
            )
            window = Window(args)
            try:
                until(lambda: window.dependencies_ready() and window.screen.image.width() == 480)
                pump(0.2)
                output = ARTIFACTS / 'p4-system-audio.mp4'
                window.start_recording(str(output))
                self.assertIsNotNone(window.record_audio)
                # Deliberately use mono 44.1 kHz music; Qt must supply stereo 48 kHz capture.
                music = array(
                    'h',
                    (int(4000 * math.sin(2 * math.pi * 440 * i / 44100)) for i in range(44100 * 4)),
                )
                wav = io.BytesIO()
                with wave.open(wav, 'wb') as file:
                    file.setnchannels(1)
                    file.setsampwidth(2)
                    file.setframerate(44100)
                    file.writeframes(music.tobytes())
                window.audio_message(
                    {
                        'op': 'start',
                        'session': 999,
                        'volume': 50,
                        'data': base64.b64encode(wav.getvalue()).decode(),
                    }
                )
                until(lambda: window.record_audio.ends['music'] > 0, 10)
                effect = array(
                    'h', (int(4000 * math.sin(2 * math.pi * 880 * i / 16000)) for i in range(16000))
                )
                window.audio_message(
                    {
                        'op': 'effect-load',
                        'handle': 999,
                        'info': {
                            'offset': 0,
                            'bytes': len(effect) * 2,
                            'rate': 16000,
                            'channels': 1,
                        },
                        'data': base64.b64encode(effect.tobytes()).decode(),
                    }
                )
                window.audio_message({'op': 'effect', 'handle': 999})
                pump(0.8)
                self.assertGreater(window.record_audio.ends['effects'], 0)
                window.audio_message({'op': 'pause'})
                window.audio_message({'op': 'effect-stop', 'handle': 999, 'ms': 0})
                pump(0.3)
                window.audio_message({'op': 'resume'})
                pump(0.5)
                frames = window.record_frames
                window.stop_recording()
                until(lambda: window.muxer is None)
                self.assertTrue(output.exists(), window.logs.toPlainText())
                linux = '/mnt/' + str(output)[0].lower() + output.as_posix()[2:]
                probe = subprocess.run(
                    [
                        'wsl',
                        '-d',
                        args.wsl,
                        '--',
                        'ffprobe',
                        '-v',
                        'error',
                        '-show_streams',
                        '-of',
                        'json',
                        linux,
                    ],
                    capture_output=True,
                    check=True,
                )
                streams = json.loads(probe.stdout)['streams']
                video = next(s for s in streams if s['codec_type'] == 'video')
                audio = next(s for s in streams if s['codec_type'] == 'audio')
                self.assertEqual(audio['codec_name'], 'aac')
                self.assertEqual(audio['channels'], 2)
                self.assertEqual(audio['sample_rate'], '48000')
                self.assertLess(abs(float(video['duration']) - float(audio['duration'])), 0.04)
                decoded = subprocess.run(
                    [
                        'wsl',
                        '-d',
                        args.wsl,
                        '--',
                        'ffmpeg',
                        '-v',
                        'error',
                        '-i',
                        linux,
                        '-map',
                        '0:a:0',
                        '-f',
                        's16le',
                        '-ar',
                        '48000',
                        '-ac',
                        '1',
                        'pipe:1',
                    ],
                    capture_output=True,
                    check=True,
                )
                pcm = array('h')
                pcm.frombytes(decoded.stdout)

                # Both independent test tones must survive capture and AAC mixing.
                def magnitude(hz):
                    count = min(len(pcm), frames * 1600)
                    a = sum(pcm[i] * math.cos(2 * math.pi * hz * i / 48000) for i in range(count))
                    b = sum(pcm[i] * math.sin(2 * math.pi * hz * i / 48000) for i in range(count))
                    return 2 * math.hypot(a, b) / count

                self.assertGreater(magnitude(440), 150)
                self.assertGreater(magnitude(880), 150)
                self.assertNotIn('录音格式无效', window.logs.toPlainText())
            finally:
                window.close()
                APP.processEvents()


if __name__ == '__main__':
    unittest.main()
