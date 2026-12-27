"""Exercise APP frames through the desktop bridge without an attached display."""
import base64
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import zlib

from PySide6.QtCore import QProcess
from PySide6.QtGui import QImage

from main import Window, packed_rgb565


def make_frame(width, height):
    # Mark the second row and the last pixel to catch stride or rotation errors.
    data = bytearray(width * height * 2)
    data[:2] = b'\x00\xf8'
    data[width * 2 : width * 2 + 2] = b'\xe0\x07'
    data[-2:] = b'\x1f\x00'
    return {
        'type': 'frame', 'codec': 'rgb565-z', 'width': width, 'height': height,
        'data': base64.b64encode(zlib.compress(data)).decode('ascii'),
    }, bytes(data)


class FrameTests(unittest.TestCase):
    def setUp(self):
        self.window = Mock(closing=False)
        self.window.active = {'id': 'test.frame'}
        self.window.overlay = False
        self.window.core.bytesToWrite.return_value = 0

    def test_native_pixels_and_screenshots(self):
        for w, h in [(480, 480), (460, 460), (240, 320), (320, 240), (320, 480),
                     (480, 320), (241, 319), (1280, 720)]:
            with self.subTest(width=w, height=h):
                self.window.native_size = (w, h)
                message, data = make_frame(w, h)
                Window.bridge_message(self.window, message)
                image = self.window.screen.set_image.call_args.args[0]
                self.assertEqual((image.width(), image.height()), (w, h))
                self.assertEqual(image.pixelColor(0, 0).name(), '#ff0000')
                self.assertEqual(image.pixelColor(0, 1).name(), '#00ff00')
                self.assertEqual(image.pixelColor(w - 1, h - 1).name(), '#0000ff')
                self.assertEqual(packed_rgb565(image), data)
                self.assertEqual(self.window.core.write.call_args.args[0],
                                 f'B {len(data)}\n'.encode() + data)

    def test_png_fallback_and_padded_rows(self):
        self.window.native_size = (241, 319)
        message, data = make_frame(*self.window.native_size)
        Window.bridge_message(self.window, message)
        self.window.screen.image = self.window.screen.set_image.call_args.args[0]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'screen.png'
            self.assertTrue(Window.save_screenshot(self.window, path))
            self.assertFalse(QImage(str(path)).isNull())
            self.window.core.write.reset_mock()
            Window.bridge_message(self.window, {
                'type': 'frame', 'data': base64.b64encode(path.read_bytes()).decode('ascii'),
            })
            self.window.core.write.assert_called_once_with(f'B {len(data)}\n'.encode() + data)

    def test_stale_orientation_invalid_lengths_and_overlay(self):
        self.window.native_size = (320, 240)
        message, data = make_frame(320, 240)
        Window.bridge_message(self.window, make_frame(240, 320)[0])
        for payload in (zlib.compress(data[:-2]), zlib.compress(data + b'xx'),
                        zlib.compress(data)[:-1], b'bad stream'):
            Window.bridge_message(self.window, {
                **message, 'data': base64.b64encode(payload).decode('ascii'),
            })
        self.window.overlay = True
        Window.bridge_message(self.window, message)
        self.window.screen.set_image.assert_not_called()
        self.window.core.write.assert_not_called()

    def test_frame_is_ignored_during_window_shutdown(self):
        self.window.native_size = (320, 240)
        message, _ = make_frame(*self.window.native_size)
        self.window.closing = True
        Window.bridge_message(self.window, message)
        self.window.screen.set_image.assert_not_called()
        self.window.core.write.assert_not_called()

    def test_recording_keeps_the_active_resolution(self):
        window = self.window
        window.native_size = (320, 240)
        Window.bridge_message(window, make_frame(320, 240)[0])
        window.screen.image = window.screen.set_image.call_args.args[0]
        window.record_size = window.screen.image.size()
        window.encoder.state.return_value = QProcess.ProcessState.Running
        window.encoder.bytesToWrite.return_value = 0
        window.record_since, window.record_frames = 1.0, 0
        with patch('main.time.monotonic', return_value=1.01):
            Window.record_frame(window)
        rgb = window.encoder.write.call_args.args[0]
        self.assertEqual(len(rgb), 320 * 240 * 3)
        self.assertEqual(rgb[:3], b'\xff\x00\x00')
        self.assertEqual(rgb[-3:], b'\x00\x00\xff')
        window.native_size = (240, 320)
        Window.bridge_message(window, make_frame(240, 320)[0])
        window.screen.image = window.screen.set_image.call_args.args[0]
        Window.record_frame(window)
        window.stop_recording.assert_called_once()
