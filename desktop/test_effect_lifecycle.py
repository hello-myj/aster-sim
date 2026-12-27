"""Exercise the desktop mixer's real PCM stream without opening an audio device."""

from importlib.util import find_spec
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from unittest import TestCase, main
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[1]
CORE = ROOT / (
    'build/desktop-windows/aster-desktop-core.exe'
    if sys.platform == 'win32'
    else 'build/desktop-core/aster-desktop-core'
)


def load(handle):
    # A nonconstant, 100 ms mono ramp makes cursor reset visible in the PCM.
    data = struct.pack('<2205h', *range(1000, 3205))
    return f'L {handle} 22050 1 {len(data)}\n'.encode() + data


def play(handle):
    return f'E {handle} 0 0 0 0 65536 42000 0\n'.encode()


class EffectLifecycle(TestCase):
    def render(self, commands):
        with tempfile.TemporaryDirectory(dir=ROOT / 'build') as sd:
            out = subprocess.run(
                [str(CORE), '480', '480', sd],
                input=b'H\n' + commands + b'Q\n',
                capture_output=True,
                check=True,
                timeout=10,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            ).stdout
        frames, data = [], b''
        offset = 0
        while offset < len(out):
            magic, kind, size = struct.unpack_from('<III', out, offset)
            self.assertEqual(magic, 0x4D495341)
            offset += 12
            self.assertLessEqual(offset + size, len(out))
            if kind == 3:
                data += out[offset : offset + size]
            if kind == 4:
                frames.append(data)
                data = b''
            offset += size
        return frames

    def test_stop_halts_pcm_but_cached_handles_can_retrigger(self):
        tick = b'T 16\n'
        frames = self.render(
            load(11) + play(11) + tick
            + b'Z stop\n' + tick
            + b'Z stop\n' + play(11) + tick  # start_file sends another stop
            + play(11) + tick  # same handle restarts, no layering
            + b'X 11\n' + play(11) + tick
        )
        first = frames[0]
        self.assertEqual(len(first), 16 * 48 * 4)
        self.assertTrue(any(first))
        self.assertEqual([bool(data) for data in frames], [True, False, True, True, False])
        self.assertEqual(first, frames[2])
        self.assertEqual(first, frames[3])

    def test_session_reset_drops_all_four_handles_and_releases_slots(self):
        frames = self.render(
            b''.join(load(h) for h in range(11, 15))
            + b'Z\n' + b''.join(play(h) for h in range(11, 15)) + b'T 16\n'
            + b''.join(load(h) for h in range(20, 24)) + play(23) + b'T 16\n'
        )
        self.assertEqual([bool(data) for data in frames], [False, True])

    def test_bridge_distinguishes_music_from_app_switch_and_home(self):
        if find_spec('PySide6') is None:
            self.skipTest('Desktop Python dependencies are not installed')
        from main import Window

        window = Mock(closing=False)
        window.stop_audio = lambda **kw: Window.stop_audio(window, **kw)
        window.audio_message = lambda msg: Window.audio_message(window, msg)
        window.native_size = window.base_size = (480, 480)
        window.pending_launch = None
        window.profile = {'label': 'Test'}
        window.catalog = []
        window.pcm_queue = bytearray(b'old effects')
        window.active = {'name': 'first'}
        ready = {'type': 'ready', 'manifest': {'name': 'second'}, 'width': 480, 'height': 480}
        Window.bridge_message(window, {'type': 'audio', 'op': 'stop'})
        self.assertFalse(window.pcm_queue)
        self.assertIsNone(window.music_session)
        Window.bridge_message(window, ready)
        Window.bridge_message(window, {'type': 'home'})
        commands = [call.args[0] for call in window.native_command.call_args_list]
        self.assertEqual(commands, ['Z stop', 'Z', 'H', 'Z', 'R'])

        # The worker may exit abruptly without sending a stop or unload first.
        Window.bridge_message(window, ready)
        window.native_command.reset_mock()
        window.music_session = 42
        window.pcm_queue.extend(b'pending')
        Window.bridge_message(window, {'type': 'home', 'error': 'APP process exited 1'})
        commands = [call.args[0] for call in window.native_command.call_args_list]
        self.assertEqual(commands, ['Z', 'R'])
        self.assertFalse(window.pcm_queue)
        self.assertIsNone(window.music_session)
        window.error.assert_called_once_with('APP process exited 1')


if __name__ == '__main__':
    main()
