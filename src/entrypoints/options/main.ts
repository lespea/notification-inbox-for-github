import '../../assets/app.css';
import { installDevGitHub } from 'virtual:dev-github';
import { mount } from 'svelte';
import { browser } from 'wxt/browser';
import App from './App.svelte';

// This page asks GitHub about a pasted token itself. (`just dev-fake` only.)
if (__DEV_FAKE_GITHUB__) installDevGitHub(browser);

mount(App, { target: document.body });
